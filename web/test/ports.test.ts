import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { connect as netConnect } from "node:net";
import { describe, test } from "node:test";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  assertValidPort,
  buildPreviewUrl,
  parsePreviewRequestUrl,
  parseSbxPortListJson,
  parseSsListeningOutput,
  rewriteHtmlForPreview,
  rewriteRedirectLocation,
  rewriteSetCookieHeader,
  SandboxPreviewProxy,
} from "../src/ports.ts";
import { createNodeHttpServer } from "../src/server.ts";
import type { PublishedPortInfo } from "../src/types.ts";

describe("Sandbox port parsing and validation", () => {
  test("validates ports and builds/parses preview routes", () => {
    assert.equal(assertValidPort(8080), 8080);
    assert.equal(assertValidPort("3000"), 3000);
    assert.throws(() => assertValidPort(0));
    assert.throws(() => assertValidPort(70000));
    assert.throws(() => assertValidPort("abc"));

    assert.equal(buildPreviewUrl("family-767d", 8080), "/preview/family-767d/8080/");
    assert.equal(buildPreviewUrl("family-767d", 8080, "/recipes"), "/preview/family-767d/8080/recipes");

    assert.deepEqual(parsePreviewRequestUrl("/preview/family-767d/8080?tab=1"), {
      sandboxName: "family-767d",
      port: 8080,
      hasTrailingSlashOrPath: false,
      upstreamPath: "/?tab=1",
      previewPrefix: "/preview/family-767d/8080",
      search: "?tab=1",
    });

    assert.deepEqual(parsePreviewRequestUrl("/preview/family-767d/8080/assets/app.js?v=2"), {
      sandboxName: "family-767d",
      port: 8080,
      hasTrailingSlashOrPath: true,
      upstreamPath: "/assets/app.js?v=2",
      previewPrefix: "/preview/family-767d/8080",
      search: "?v=2",
    });

    assert.equal(parsePreviewRequestUrl("/api/sandboxes"), null);
    assert.throws(() => parsePreviewRequestUrl("/preview/family-767d/99999/"));
  });

  test("parses sbx port ls/publish JSON and deduplicates IPv4/IPv6 entries", () => {
    const raw = JSON.stringify([
      { host_ip: "::1", host_port: 50001, sandbox_port: 8080, protocol: "tcp6" },
      { host_ip: "127.0.0.1", host_port: 49152, sandbox_port: 8080, protocol: "tcp4" },
      { host_ip: "", host_port: 0, sandbox_port: 3000, protocol: "tcp4", status: "inactive" },
    ]);
    const parsed = parseSbxPortListJson(raw, "family-767d");
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      sandboxPort: 3000,
      hostIp: null,
      hostPort: null,
      protocol: "tcp4",
      active: false,
      previewUrl: "/preview/family-767d/3000/",
    });
    assert.deepEqual(parsed[1], {
      sandboxPort: 8080,
      hostIp: "127.0.0.1",
      hostPort: 49152,
      protocol: "tcp4",
      active: true,
      previewUrl: "/preview/family-767d/8080/",
    });
  });

  test("parses ss -H -ltnp output inside sandbox", () => {
    const sample = [
      'LISTEN 0 5 0.0.0.0:8080 0.0.0.0:* users:(("python3",pid=412,fd=3))',
      'LISTEN 0 511 [::]:3000 [::]:* users:(("node",pid=520,fd=21))',
      'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:*',
      'LISTEN 0 128 *:5173 *:* users:(("vite",pid=600,fd=12))',
    ].join("\n");
    const parsed = parseSsListeningOutput(sample, "demo");
    assert.deepEqual(parsed, [
      {
        port: 3000,
        bindAddress: "::",
        process: "node",
        pid: 520,
        previewUrl: "/preview/demo/3000/",
      },
      {
        port: 5173,
        bindAddress: "0.0.0.0",
        process: "vite",
        pid: 600,
        previewUrl: "/preview/demo/5173/",
      },
      {
        port: 8080,
        bindAddress: "0.0.0.0",
        process: "python3",
        pid: 412,
        previewUrl: "/preview/demo/8080/",
      },
    ]);
  });

  test("rewrites redirects, Set-Cookie paths, and root-relative HTML URLs safely", () => {
    const prefix = "/preview/family-767d/8080";
    assert.equal(rewriteRedirectLocation("/dashboard?a=1", prefix, 8080), `${prefix}/dashboard?a=1`);
    assert.equal(
      rewriteRedirectLocation("http://localhost:8080/recipes", prefix, 8080),
      `${prefix}/recipes`
    );
    assert.equal(rewriteRedirectLocation("https://example.com/out", prefix, 8080), "https://example.com/out");
    assert.equal(rewriteRedirectLocation(`${prefix}/already`, prefix, 8080), `${prefix}/already`);

    assert.equal(
      rewriteSetCookieHeader("sid=abc; Path=/; HttpOnly", prefix),
      `sid=abc; Path=${prefix}/; HttpOnly`
    );

    const html = [
      `<link rel="stylesheet" href="/css/app.css">`,
      `<script src='/js/main.js'></script>`,
      `<a href="relative.html">rel</a>`,
      `<a href="//cdn.example.com/lib.js">proto</a>`,
      `<a href="${prefix}/already">already</a>`,
      `<style>.bg { background: url(/img/hero.png); }</style>`,
    ].join("\n");
    const rewritten = rewriteHtmlForPreview(html, prefix);
    assert.match(rewritten, /href="\/preview\/family-767d\/8080\/css\/app\.css"/);
    assert.match(rewritten, /src='\/preview\/family-767d\/8080\/js\/main\.js'/);
    assert.match(rewritten, /href="relative\.html"/);
    assert.match(rewritten, /href="\/\/cdn\.example\.com\/lib\.js"/);
    assert.match(rewritten, /href="\/preview\/family-767d\/8080\/already"/);
    assert.match(rewritten, /url\(\/preview\/family-767d\/8080\/img\/hero\.png\)/);
  });
});

describe("SandboxPreviewProxy & server integration", () => {
  test("proxies HTTP, HTML rewriting, redirects, stale-port retries, WebSockets, and ports API", async () => {
    // 1. Start a fake upstream server mimicking a sandbox web app (HTTP + WS upgrade)
    let lastHostHeader = "";
    let lastPrefixHeader = "";
    const upstream = createHttpServer((req, res) => {
      lastHostHeader = String(req.headers.host || "");
      lastPrefixHeader = String(req.headers["x-forwarded-prefix"] || "");
      if (req.url === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "meal=ok; Path=/; HttpOnly",
        });
        res.end('<html><body><a href="/recipes">Recipes</a><img src="pic.png"></body></html>');
        return;
      }
      if (req.url === "/go") {
        res.writeHead(302, { Location: "/recipes" });
        res.end();
        return;
      }
      if (req.url === "/api/ping") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, host: req.headers.host }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });

    upstream.on("upgrade", (req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `X-Echo-Path: ${req.url}\r\n\r\n`
      );
      socket.on("data", (chunk) => {
        socket.write(chunk);
      });
      socket.on("end", () => {
        socket.end();
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    // 2. Wire mock SandboxPreviewProxy into a real Node HTTP sbx-web server
    let keepalive = false;
    let publishCalls = 0;
    let simulateStalePortOnce = false;
    const publishedMap = new Map<number, PublishedPortInfo>();

    const previewProxy = new SandboxPreviewProxy({
      listPublishedPortsFn: async () => Array.from(publishedMap.values()),
      publishPortFn: async (name, port) => {
        publishCalls++;
        const hostPort = simulateStalePortOnce ? 1 : upstreamPort;
        simulateStalePortOnce = false;
        const info: PublishedPortInfo = {
          sandboxPort: port,
          hostIp: "127.0.0.1",
          hostPort,
          protocol: "tcp4",
          active: true,
          previewUrl: buildPreviewUrl(name, port, "/"),
        };
        publishedMap.set(port, info);
        return info;
      },
      unpublishPortFn: async (_name, port) => {
        publishedMap.delete(port);
      },
      ensureKeepaliveFn: async () => {
        keepalive = true;
        return { active: true, pid: 12345 };
      },
      isKeepaliveActiveFn: () => keepalive,
      stopKeepaliveFn: () => {
        keepalive = false;
        return true;
      },
    });

    const { httpServer, app } = await createNodeHttpServer({
      hostDbPath: ":memory:",
      durableStorage: new MemoryStorage(),
      legacyStateDbPath: null,
      envFactory: () => new NodeExecutionEnv({ cwd: process.cwd() }),
      images: null,
      previewProxy,
      listLiveSandboxesFn: async () => [
        {
          name: "family-767d",
          status: "running",
          effective_working_dir: "/home/agent/workspace",
        },
      ],
      listListeningPortsFn: async (name) => [
        {
          port: 8080,
          bindAddress: "0.0.0.0",
          process: "python3",
          pid: 42,
          previewUrl: buildPreviewUrl(name, 8080, "/"),
        },
      ],
    });

    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
    const serverPort = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${serverPort}`;

    try {
      // Trailing slash redirect on /preview/:name/:port
      const noSlash = await fetch(`${baseUrl}/preview/family-767d/8080?x=1`, {
        redirect: "manual",
      });
      assert.equal(noSlash.status, 302);
      assert.equal(noSlash.headers.get("location"), "/preview/family-767d/8080/?x=1");
      await noSlash.text();

      // Proxied HTML request auto-publishes port, ensures keepalive, rewrites HTML & Set-Cookie
      const htmlRes = await fetch(`${baseUrl}/preview/family-767d/8080/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(keepalive, true);
      assert.equal(publishCalls, 1);
      assert.equal(lastHostHeader, "localhost:8080");
      assert.equal(lastPrefixHeader, "/preview/family-767d/8080");
      assert.match(htmlRes.headers.get("set-cookie") || "", /Path=\/preview\/family-767d\/8080\//);
      const htmlText = await htmlRes.text();
      assert.match(htmlText, /href="\/preview\/family-767d\/8080\/recipes"/);
      assert.match(htmlText, /src="pic\.png"/);

      // Redirect header rewriting
      const redirRes = await fetch(`${baseUrl}/preview/family-767d/8080/go`, {
        redirect: "manual",
      });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), "/preview/family-767d/8080/recipes");
      await redirRes.text();

      // JSON passthrough uses cached host port without re-publishing
      const jsonRes = await fetch(`${baseUrl}/preview/family-767d/8080/api/ping`);
      assert.equal(jsonRes.status, 200);
      assert.deepEqual(await jsonRes.json(), { ok: true, host: "localhost:8080" });
      assert.equal(publishCalls, 1);

      // Stale cached port triggers 1 refresh retry and recovers transparently
      previewProxy.invalidate("family-767d", 8080);
      publishedMap.set(8080, {
        sandboxPort: 8080,
        hostIp: "127.0.0.1",
        hostPort: 1, // unreachable port -> ECONNREFUSED
        protocol: "tcp4",
        active: true,
        previewUrl: "/preview/family-767d/8080/",
      });
      // Prime cache with unreachable port via listPublished
      await previewProxy.listPublished("family-767d");
      const recoveredRes = await fetch(`${baseUrl}/preview/family-767d/8080/api/ping`);
      assert.equal(recoveredRes.status, 200);
      assert.equal(publishCalls, 2);

      // WebSocket upgrade tunneling
      const wsResult = await new Promise<string>((resolveWs, rejectWs) => {
        const sock = netConnect(serverPort, "127.0.0.1");
        let received = "";
        sock.once("connect", () => {
          sock.write(
            "GET /preview/family-767d/8080/ws/live HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${serverPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n\r\n"
          );
        });
        sock.on("data", (chunk) => {
          received += chunk.toString("utf8");
          if (received.includes("101 Switching Protocols") && !received.includes("hello-ws")) {
            sock.write("hello-ws");
          } else if (received.includes("hello-ws")) {
            sock.destroy();
            resolveWs(received);
          }
        });
        sock.on("error", rejectWs);
      });
      assert.match(wsResult, /101 Switching Protocols/);
      assert.match(wsResult, /X-Echo-Path: \/ws\/live/);
      assert.match(wsResult, /hello-ws/);

      // Ports & Keepalive REST API routes
      const portsRes = await fetch(`${baseUrl}/api/sandboxes/family-767d/ports`);
      assert.equal(portsRes.status, 200);
      const portsData = (await portsRes.json()) as {
        vmStatus: string;
        keepaliveActive: boolean;
        listening: Array<{ port: number }>;
        published: Array<{ sandboxPort: number }>;
      };
      assert.equal(portsData.vmStatus, "running");
      assert.equal(portsData.keepaliveActive, true);
      assert.equal(portsData.listening[0]?.port, 8080);
      assert.equal(portsData.published[0]?.sandboxPort, 8080);

      const pubRes = await fetch(`${baseUrl}/api/sandboxes/family-767d/ports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ port: 3000 }),
      });
      assert.equal(pubRes.status, 201);
      await pubRes.text();
      assert.equal(publishedMap.has(3000), true);

      const unpubRes = await fetch(`${baseUrl}/api/sandboxes/family-767d/ports/3000`, {
        method: "DELETE",
      });
      assert.equal(unpubRes.status, 200);
      await unpubRes.text();
      assert.equal(publishedMap.has(3000), false);

      const stopKaRes = await fetch(`${baseUrl}/api/sandboxes/family-767d/keepalive`, {
        method: "DELETE",
      });
      assert.equal(stopKaRes.status, 200);
      await stopKaRes.text();
      assert.equal(keepalive, false);

      const startKaRes = await fetch(`${baseUrl}/api/sandboxes/family-767d/keepalive`, {
        method: "POST",
      });
      assert.equal(startKaRes.status, 200);
      await startKaRes.text();
      assert.equal(keepalive, true);

      // Friendly 502 HTML error page when upstream refuses connection
      simulateStalePortOnce = true;
      publishedMap.delete(9999);
      const errRes = await fetch(`${baseUrl}/preview/family-767d/9999/`, {
        headers: { Accept: "text/html" },
      });
      assert.equal(errRes.status, 502);
      assert.match(errRes.headers.get("content-type") || "", /text\/html/);
      const errHtml = await errRes.text();
      assert.match(errHtml, /No server listening on port 9999/);
      assert.match(errHtml, /Back to Chat/);
    } finally {
      const closeHttp = new Promise<void>((r) => httpServer.close(() => r()));
      httpServer.closeAllConnections?.();
      await closeHttp;
      await app.close();
      const closeUpstream = new Promise<void>((r) => upstream.close(() => r()));
      upstream.closeAllConnections?.();
      await closeUpstream;
    }
  });
});
