/**
 * openlist-adapter 单元测试：URL 规范化、路径穿越校验、客户端接口调用、错误处理与重试。
 * 运行：node --import tsx --test tests/p4/openlist-adapter.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  OpenListAdapterError,
  OpenListClient,
  normalizeBaseUrl,
  validatePath,
} from "../../packages/openlist-adapter/src/index.ts";
import { startOpenListStub } from "../p3/openlist-stub.ts";

test("normalizeBaseUrl 规范化与安全校验", () => {
  assert.equal(normalizeBaseUrl("https://alist.example.com///"), "https://alist.example.com");
  assert.equal(normalizeBaseUrl("http://192.168.1.10:5244/sub/"), "http://192.168.1.10:5244/sub");

  for (const bad of [
    "not-a-url",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https://example.com?q=1",
    "https://example.com#hash",
  ]) {
    assert.throws(() => normalizeBaseUrl(bad), OpenListAdapterError, `应拒绝 ${bad}`);
  }
});

test("validatePath 拒绝非法或穿越路径", () => {
  validatePath("/");
  validatePath("/movies/a.mkv");
  for (const bad of ["movies/a.mkv", "", "/../secret", "/movies/../etc/passwd"]) {
    assert.throws(() => validatePath(bad), OpenListAdapterError, `应拒绝路径 ${bad}`);
  }
});

test("OpenListClient 结合 stub 完成登录、列目录、取详情与搜索", async () => {
  const port = 8931;
  const stub = await startOpenListStub(port);
  try {
    const unauthed = new OpenListClient({ baseUrl: `http://localhost:${port}`, retries: 0 });
    await assert.rejects(
      () => unauthed.listDir("/"),
      (err: unknown) => err instanceof OpenListAdapterError && err.kind === "config",
    );

    const client = new OpenListClient({ baseUrl: `http://localhost:${port}` });
    assert.equal(client.hasToken, false);
    await client.login("stub", "stub");
    assert.equal(client.hasToken, true);

    const root = await client.listDir("/");
    assert.ok(root.content?.some((item) => item.name === "movies" && item.is_dir));

    const detail = await client.getFile("/movies/a.mkv");
    assert.equal(detail.name, "a.mkv");
    assert.ok(detail.raw_url?.includes("sign=STUB-SIGN-a.mkv"));
    assert.ok(detail.related?.some((r) => r.name === "a.srt"));

    const search = await client.search("mkv");
    assert.ok(search.content?.some((item) => item.name === "a.mkv"));
  } finally {
    await stub.close();
  }
});

test("OpenListClient 对 503 重试，对 4xx/业务错误不重试", async () => {
  let listCalls = 0;
  let apiErrCalls = 0;
  const srv = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/api/fs/list") {
      listCalls++;
      if (listCalls < 3) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 503, message: "busy" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 200, message: "ok", data: { content: [], total: 0 } }));
      return;
    }
    if (url === "/api/fs/get") {
      apiErrCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 404, message: "not found", data: null }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, resolve));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const client = new OpenListClient({ baseUrl: `http://127.0.0.1:${port}`, token: "t", retries: 2 });
    const list = await client.listDir("/");
    assert.equal(list.total, 0);
    assert.equal(listCalls, 3, "503 应自动重试直至成功");

    await assert.rejects(
      () => client.getFile("/missing.mkv"),
      (err: unknown) => err instanceof OpenListAdapterError && err.kind === "api" && err.apiCode === 404,
    );
    assert.equal(apiErrCalls, 1, "业务错误不应重试");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
