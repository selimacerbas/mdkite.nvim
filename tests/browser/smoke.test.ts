// One end-to-end gate for the page: a headless Neovim serves a buffer, a
// headless Chromium renders it, and an edit made through Neovim's RPC reaches
// the page the way a user's edit does, through the plugin's own autocmds and
// its SSE push, with no explicit refresh. It needs network: the page loads
// its libraries from jsDelivr and unpkg until they ship with the plugin. The
// printed diagnosis is the record of a red run (no screenshot is kept), and
// an interrupted run (SIGINT) still leaves Playwright's own profile behind.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { chromium, type Browser, type Download, type Page, type Request, type Route } from "playwright";

const root = realpathSync(resolve(import.meta.dir, "..", ".."));

let work = "";
let outLog = "";
let errLog = "";
let sock = "";
let env: Record<string, string | undefined> = {};
let kitehost = "";
let kitehostEntry = "";
let nvim: ReturnType<typeof Bun.spawn> | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
let url = "";
const consoleLines: string[] = [];
const pageErrors: string[] = [];
const failedRequests: string[] = [];
const badResponses: string[] = [];
const pending = new Set<Request>();

// Each file beside the document and the reference that names it: the first
// two are percent-encoded by markdown-it, 50%25.png names a literal %25 the
// way CommonMark escapes it, q#r.png an escaped # and a#b+c&d.png the
// characters a query or a fragment would read (its # escaped too, since a raw
// # in a reference starts a fragment, not a name), and the raw-HTML 100%.png
// is no valid percent-encoding, so the page sends it as written.
const IMAGES: [string, string][] = [
  ["测试.png", "![cjk](./测试.png)"],
  ["my pic.png", "![spaced](<my pic.png>)"],
  ["50%25.png", "![percent](50%2525.png)"],
  ["q#r.png", "![hash](q%23r.png)"],
  ["a#b+c&d.png", "![query](<a%23b+c&d.png>)"],
  ["100%.png", '<img alt="raw" src="100%.png">'],
];

// The Markdown files the document's relative links open in place, under
// the previewed file's folder, which is the asset route's root: a section
// far enough down to need a scroll, with a link to it from the top and one
// above the root, a name markdown-it percent-encodes, and a folder whose
// document links and shows an image from that folder. page.html is a file
// of another kind, which a link leaves the page for, as on main.
const paragraphs = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i}\n`).join("\n");
const LINKED: [string, string][] = [
  [
    "sibling.md",
    `# Sibling\n\nsibling body\n\n[deep again](#deep-section) [up](../up.md)\n\n${paragraphs(40, "before")}\n## Deep Section\n\ndeep text\n\n${paragraphs(20, "after")}`,
  ],
  ["笔记 one.md", "# Notes CJK\n\ncjk body\n"],
  ["sub/nested.md", "# Nested\n\n![pic](pic.png)\n\n[inner](inner.md)\n"],
  ["sub/inner.md", "# Inner\n\ninner body\n"],
  ["page.html", "<h1>Page</h1>\n"],
  ["shape.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Shape</h1></body></html>\n'],
];

// Markdown names that reach a file of another kind through a symbolic link,
// each to be refused: the server types a file, and sandboxes an active
// document, by the file a path reaches, so a page is typed and sandboxed, an
// XHTML document sandboxed but left untyped, and a picture typed alone.
const DISGUISED: [string, string][] = [
  ["page.md", "page.html"],
  ["shape.md", "shape.xhtml"],
  ["pic.md", "sub/pic.png"],
];

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();
const readText = (p: string) => (p && existsSync(p) ? readFileSync(p, "utf8") : "");

// The lookup tests/helpers.lua's H.rtp makes, so the suites and this test
// load the same kitehost: KITEHOST_RTP, else LIVE_SERVER_RTP, its name
// before 2.0.0, through 2.x (an empty one reads as unset), a relative one
// resolved against the repository root (tests/run.sh runs the suites from
// there, make test-browser runs this from tests/browser); then
// ./kitehost-rtp and the sibling clone by its name, then by its name before
// 2.0.0. The name found goes on the runtimepath as it is, so a link to a
// directory whose real name the runtimepath would split still loads. The
// real name is what the origin proof compares.
function findKitehost(): { entry: string; real: string } {
  const candidates: string[] = [];
  for (const variable of ["KITEHOST_RTP", "LIVE_SERVER_RTP"]) {
    const override = process.env[variable];
    if (override) {
      const named = resolve(root, override);
      if (!isDir(named)) throw new Error(`${variable} is set but is not a directory: ${override}`);
      candidates.push(named);
      break;
    }
  }
  candidates.push(
    join(root, "kitehost-rtp"),
    join(dirname(root), "kitehost.nvim"),
    join(dirname(root), "live-server.nvim"),
  );
  const found = candidates.find(isDir);
  if (!found) throw new Error(`kitehost.nvim not found: set KITEHOST_RTP or clone it to ${candidates.join(" or ")}`);
  return { entry: found, real: realpathSync(found) };
}

function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

async function pageState(): Promise<string> {
  if (!page) return "no page";
  try {
    return await within(
      5_000,
      "reading the page state",
      page.evaluate(
        () =>
          `readyState ${document.readyState}; #content: ${JSON.stringify((document.getElementById("content")?.innerText ?? "").slice(0, 500))}`,
      ),
    );
  } catch (e) {
    return (e as Error).message;
  }
}

async function diagnosis(): Promise<string> {
  return [
    `neovim exit: ${!nvim ? "not started" : nvim.signalCode ? "none" : (nvim.exitCode ?? "running")}, signal: ${nvim?.signalCode ?? "none"}`,
    `neovim stdout: ${readText(outLog)}`,
    `neovim stderr: ${readText(errLog)}`,
    `page errors: ${JSON.stringify(pageErrors)}`,
    `console errors and warnings: ${JSON.stringify(consoleLines)}`,
    `pending requests (the event stream left out): ${JSON.stringify([...pending].map((r) => r.url()).filter((u) => !new URL(u).pathname.startsWith("/__live/events")))}`,
    `failed requests: ${JSON.stringify(failedRequests)}`,
    `responses 400 and up: ${JSON.stringify(badResponses)}`,
    `page state: ${await pageState()}`,
  ].join("\n");
}

async function remoteExpr(expr: string): Promise<string> {
  const p = Bun.spawn(["nvim", "--server", sock, "--remote-expr", expr], { env, stdout: "pipe", stderr: "pipe" });
  const run = (async () => {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`remote-expr ${expr} exited ${code}: ${err}`);
    return out.trim();
  })();
  try {
    return await within(10_000, `remote-expr ${expr}`, run);
  } finally {
    p.kill();
  }
}

async function waitForUrl(ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const m = readText(outLog).match(/URL (\S+)/);
    if (m) return m[1];
    if (nvim!.exitCode !== null || nvim!.signalCode !== null) break;
    await Bun.sleep(200);
  }
  const how =
    nvim!.signalCode !== null ? `killed by ${nvim!.signalCode}`
    : nvim!.exitCode !== null ? `exited ${nvim!.exitCode}`
    : `none within ${ms} ms`;
  throw new Error(`no preview URL from Neovim: ${how}\n${await diagnosis()}`);
}

// The file each module was loaded from, so a copy on a start package or an
// earlier runtimepath entry cannot stand in for the one under test.
async function proveOrigin() {
  const sources = await remoteExpr(
    `luaeval("debug.getinfo(require('mdkite').setup, 'S').source .. string.char(10) .. debug.getinfo(require('kitehost.server').start, 'S').source")`,
  );
  const [own, dep] = sources.split("\n").map((s) => realpathSync(s.replace(/^@/, "")));
  for (const [name, file, dir] of [
    ["mdkite", own, root],
    ["kitehost.server", dep, kitehost],
  ]) {
    if (!file.startsWith(dir + sep + "lua" + sep)) throw new Error(`${name} loaded from ${file}, outside ${dir}`);
  }
}

async function openPage() {
  browser = await chromium.launch({ headless: true, timeout: 20_000 });
  page = await browser.newPage();
  // The file watcher reloads too, so the text alone cannot tell whether the
  // plugin's own push arrived: record each reload the page's stream carries.
  // The check relies on the watcher naming an absolute path, which Linux
  // gives; on macOS it names content.md relatively and holds by write order.
  await page.addInitScript(() => {
    const Native = window.EventSource;
    (window as any).__reloads = [];
    window.EventSource = class extends Native {
      constructor(u: string | URL, init?: EventSourceInit) {
        super(u, init);
        this.addEventListener("reload", (e) => (window as any).__reloads.push((e as MessageEvent).data));
      }
    };
  });
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") consoleLines.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (r) => pending.add(r));
  page.on("requestfinished", (r) => pending.delete(r));
  page.on("requestfailed", (r) => {
    pending.delete(r);
    failedRequests.push(`${r.url()} ${r.failure()?.errorText ?? ""}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) badResponses.push(`${r.status()} ${r.url()}`);
  });
}

beforeAll(async () => {
  ({ entry: kitehostEntry, real: kitehost } = findKitehost());
  console.log(`kitehost.nvim: ${kitehost}`);
  work = mkdtempSync(join(tmpdir(), "mdkite-smoke-"));
  const md = join(work, "doc.md");
  sock = join(work, "nvim.sock");
  // Files, not pipes: a file can be polled with a deadline and read back
  // whole for a diagnosis, while a pipe reader cannot be cancelled.
  outLog = join(work, "nvim.out");
  errLog = join(work, "nvim.err");
  env = { ...process.env };
  for (const k of ["CONFIG", "DATA", "STATE", "CACHE"]) {
    env[`XDG_${k}_HOME`] = join(work, k.toLowerCase());
    mkdirSync(join(work, k.toLowerCase()));
  }
  // The IMAGES files beside the document (issue #47), each a 1x1 PNG, so a
  // loaded image has a natural width.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const [name] of IMAGES) writeFileSync(join(work, name), png);
  mkdirSync(join(work, "sub"));
  for (const [name, text] of LINKED) writeFileSync(join(work, name), text);
  writeFileSync(join(work, "sub", "pic.png"), png);
  for (const [name, to] of DISGUISED) symlinkSync(to, join(work, name));
  writeFileSync(md, `# Smoke\n\nfirst paragraph\n\n${IMAGES.map(([, ref]) => ref).join(" ")}\n`);
  const lua = JSON.stringify;
  const setup =
    "lua require('mdkite').setup({ open_browser = false, instance_mode = 'multi', debounce_ms = 50, " +
    "hooks = { on_start = function(u) io.stdout:write('URL ' .. u .. '\\n') io.stdout:flush() end } })";
  nvim = Bun.spawn(
    [
      "nvim", "--headless", "-u", "NONE", "--listen", sock,
      "-c", `lua vim.opt.rtp:prepend(${lua(kitehostEntry)}) vim.opt.rtp:prepend(${lua(root)})`,
      "-c", `lua vim.cmd.edit(vim.fn.fnameescape(${lua(md)})) vim.bo.filetype = 'markdown'`,
      "-c", setup, "-c", "lua require('mdkite').start()",
    ],
    { env, stdout: Bun.file(outLog), stderr: Bun.file(errLog) },
  );
  url = await waitForUrl(15_000);
  try {
    await proveOrigin();
    await openPage();
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${await diagnosis()}`);
  }
}, 60_000);

afterAll(async () => {
  try {
    if (browser) await within(10_000, "browser.close()", browser.close()).catch((e) => console.error(e.message));
  } finally {
    if (nvim) {
      nvim.kill();
      // Reap, escalating to SIGKILL, so a hung Neovim never outlives the run.
      await Promise.race([nvim.exited, Bun.sleep(3_000)]);
      if (nvim.exitCode === null && nvim.signalCode === null) {
        nvim.kill("SIGKILL");
        await Promise.race([nvim.exited, Bun.sleep(3_000)]);
      }
    }
    // A Neovim that outlived SIGKILL may still hold the directory, and an
    // error from its removal would be the one this hook reports, hiding a
    // browser.close() failure: the directory stays, and the run says so.
    if (nvim && nvim.exitCode === null && nvim.signalCode === null) {
      console.error(`neovim still running after SIGKILL; ${work} is left in place`);
    } else if (work) rmSync(work, { recursive: true, force: true });
  }
}, 30_000);

test("renders the buffer and follows an edit through the plugin's autocmds and SSE push", async () => {
  try {
    await page!.goto(url, { timeout: 40_000 });
    await page!.waitForSelector("#content h1", { timeout: 20_000 });
    expect(await page!.textContent("#content h1")).toBe("Smoke");
    expect(await page!.locator("#content p").count()).toBe(2);
    // The header names the file whose content the page shows, read in the
    // same sync as the content, so it is there once the heading is.
    expect(await page!.textContent("#header-path .header-path-text")).toBe("doc.md");
    expect(await page!.isVisible("#header-path")).toBe(true);
    // Each image loads through the asset route; a path encoded twice named
    // no file and answered 404 (issue #47).
    await page!
      .waitForFunction(
        (n) => {
          const imgs = [...document.querySelectorAll<HTMLImageElement>("#content img")];
          return imgs.length === n && imgs.every((img) => img.complete && img.naturalWidth > 0);
        },
        IMAGES.length,
        { timeout: 15_000 },
      )
      .catch(() => {
        throw new Error(`the images ${JSON.stringify(IMAGES.map(([name]) => name))} never loaded within 15000 ms`);
      });
    // The page keeps the token it was handed under its own name, as
    // kitehost's client keeps kitehost:t, so a refresh finds it there.
    const token = await within(
      5_000,
      "reading the token",
      page!.evaluate(() => ({
        baked: document.documentElement.dataset.liveToken ?? "",
        stored: sessionStorage.getItem("mdkite:t"),
      })),
    );
    expect(token.stored).toMatch(/^[0-9a-f]{32}$/);
    expect(token.stored).toBe(token.baked);

    // The page subscribes only after its first render and never replays a
    // reload it missed, so an edit made before the stream opens is lost.
    await page!.waitForSelector("#statusDot.connected", { timeout: 15_000 }).catch(() => {
      throw new Error("the page never connected its event stream within 15000 ms");
    });

    await remoteExpr("nvim_buf_set_lines(0, -1, -1, v:false, ['', 'second paragraph'])");
    await page!
      .waitForFunction(() => document.getElementById("content")?.innerText.includes("second paragraph"), null, {
        timeout: 15_000,
      })
      .catch(() => {
        throw new Error("the edit never reached the page within 15000 ms: the update was missed");
      });
    expect(await page!.locator("#content p").count()).toBe(3);
    const reloads: string[] = await within(5_000, "reading the reloads", page!.evaluate(() => (window as any).__reloads));
    // Decoded, since the payload's escaping is the JSON library's (0.10 writes a slash as \/).
    const pushed = reloads.some((d) => {
      try {
        return JSON.parse(d)?.path === "content.md";
      } catch {
        return false;
      }
    });
    if (!pushed) {
      throw new Error(`the plugin's own reload push never reached the page; reloads seen: ${JSON.stringify(reloads)}`);
    }

    // The zoomed diagram follows an edit to its own source and to no other:
    // lines added above it move its source line and its block id, and a
    // lookup by either found the diagram above. It runs inside this test
    // because make test-browser admits one.
    const setLines = (lines: string[]) =>
      remoteExpr(`nvim_buf_set_lines(0, 0, -1, v:false, [${lines.map((l) => `'${l.replace(/'/g, "''")}'`).join(", ")}])`);
    const zoomed = () =>
      within(
        5_000,
        "reading the overlay",
        page!.evaluate(() =>
          [...document.querySelectorAll("#overlay.active #overlay-panzoom-inner svg g.node")]
            .map((n) => (n.textContent ?? "").trim())
            .sort()
            .join(" "),
        ),
      );
    const above = ["```mermaid", "graph TD", "  X-->Y", "```", ""];
    await setLines([...above, "```mermaid", "graph TD", "  A-->B", "```"]);
    // The drawings alone: each block's expand button holds an svg too, so a
    // count of every svg reads 2 once one diagram has drawn.
    await page!
      .waitForFunction(
        () => document.querySelectorAll("#content .mermaid-block.mermaid-rendered .mermaid-svg-wrap > svg").length === 2,
        null,
        { timeout: 15_000 },
      )
      .catch(() => {
        throw new Error("the two diagrams never rendered within 15000 ms");
      });
    await page!.locator("#content .mermaid-block").nth(1).locator(".mermaid-expand-btn").click({ timeout: 5_000 });
    expect(await zoomed()).toBe("A B");
    await page!.click("#ovZoomIn", { timeout: 5_000 });
    const zoom = await page!.textContent("#ovZoomReset");
    const filler = Array.from({ length: 12 }, (_, i) => [`filler ${i}`, ""]).flat();
    await setLines([...above, ...filler, "```mermaid", "graph TD", "  A-->B", "  B-->C", "```"]);
    await page!
      .waitForFunction(
        () => [...document.querySelectorAll("#overlay-panzoom-inner svg g.node")].some((n) => n.textContent?.trim() === "C"),
        null,
        { timeout: 15_000 },
      )
      .catch(async () => {
        throw new Error(`the zoomed diagram never showed its new node within 15000 ms; the overlay shows ${await zoomed()}`);
      });
    expect(await zoomed()).toBe("A B C");
    expect(await page!.textContent("#ovZoomReset")).toBe(zoom);
    // A diagram inserted above moves the zoomed one to another place, so a
    // lookup by place alone would show X Y: the overlay keeps its render.
    const inserted = ["```mermaid", "graph TD", "  P-->Q", "```", ""];
    await setLines([...inserted, ...above, ...filler, "```mermaid", "graph TD", "  A-->B", "  B-->C", "```"]);
    await page!
      .waitForFunction(
        () =>
          document.querySelectorAll("#content .mermaid-block").length === 3 &&
          !document.querySelector("#content .mermaid-block:not(.mermaid-rendered)"),
        null,
        { timeout: 15_000 },
      )
      .catch(() => {
        throw new Error("the inserted diagram never rendered within 15000 ms");
      });
    expect(await zoomed()).toBe("A B C");
    // With the zoomed diagram deleted, the overlay keeps its last render.
    // A sync redraws the overlay right after its last diagram render, with
    // no task between, so once one rendered block is left it had its chance.
    await setLines(above);
    await page!
      .waitForFunction(
        () =>
          document.querySelectorAll("#content .mermaid-block").length === 1 &&
          !document.querySelector("#content .mermaid-block:not(.mermaid-rendered)"),
        null,
        { timeout: 15_000 },
      )
      .catch(() => {
        throw new Error("deleting the zoomed diagram never reached the page within 15000 ms");
      });
    expect(await zoomed()).toBe("A B C");

    // A browser that cannot load mermaid still previews, each diagram as its
    // source: a failed static import stopped the page's whole module. A page
    // of its own, so the aborted request stays out of the lists below.
    const bare = await browser!.newPage();
    const bareErrors: string[] = [];
    bare.on("pageerror", (e) => bareErrors.push(e.message));
    try {
      let aborted = 0;
      await bare.route(/\/npm\/mermaid@[^/]+\/dist\/mermaid\.esm\.min\.mjs$/, (r) => {
        aborted++;
        return r.abort();
      });
      await bare.goto(url, { timeout: 40_000 });
      await bare
        .waitForFunction(
          (src) => document.querySelector("#content .mermaid-block .code-wrap pre code")?.textContent === src,
          `${above.slice(1, 3).join("\n")}\n`,
          { timeout: 15_000 },
        )
        .catch(async () => {
          const shown = await bare.evaluate(() => document.getElementById("content")?.innerText ?? "").catch((e) => e.message);
          throw new Error(
            `with mermaid unreachable the diagram never showed as its source within 15000 ms; page errors ${JSON.stringify(bareErrors)}; #content ${JSON.stringify(shown.slice(0, 500))}`,
          );
        });
      // The source shows because this route refused mermaid, no other cause.
      expect(aborted).toBeGreaterThan(0);
      expect(await bare.locator("#content .mermaid-expand-btn").count()).toBe(0);
      expect(bareErrors).toEqual([]);
    } finally {
      await within(10_000, "closing the page without mermaid", bare.close()).catch((e) => console.error(e.message));
    }

    // A relative link to a Markdown file shows that file in this tab, read
    // through the asset route (the LINKED files) and rendered as the buffer
    // is; Back, Forward and the header's way back move between it and the
    // live preview. The overlay left open above is closed first.
    await page!.keyboard.press("Escape");
    const linkDoc = [
      "# Links", "",
      ...Array.from({ length: 40 }, (_, i) => [`filler ${i}`, ""]).flat(),
      "[sibling](sibling.md)", "", "[section](sibling.md#deep-section)", "", "[cjk](<笔记 one.md>)", "",
      "[nested](sub/nested.md)", "", "[outside](../outside.md)", "", "[missing](missing.md)", "",
      ...DISGUISED.map(([name]) => [`[${name}](${name})`, ""]).flat(),
      "[page](page.html)", "", "[web](https://example.invalid/far.md)", "", "[abs](/abs/x.md)", "",
      "[proto](//example.invalid/proto.md)", "",
      '<a href="./sibling.md" target="_blank">blank</a> <a href="sibling.md?download" download>dl</a>', "",
      '<a href=" //example.invalid/spaced.md">spaced</a> <a href="\\\\example.invalid\\bs.md">bs</a>', "",
      '<a href="sub\\nested.md">backslashed</a>',
    ];
    const heading = (p: Page, text: string, what: string, ms = 15_000) =>
      p.waitForFunction((t) => document.querySelector("#content h1")?.textContent === t, text, { timeout: ms }).catch(async () => {
        const shown = await p.evaluate(() => document.querySelector("#content h1")?.textContent ?? "").catch((e) => e.message);
        throw new Error(`${what}: the page never showed the heading ${JSON.stringify(text)} within ${ms} ms; it shows ${JSON.stringify(shown)}`);
      });
    const view = () =>
      within(
        5_000,
        "reading the view",
        page!.evaluate(() => ({
          href: location.href,
          length: history.length,
          state: JSON.stringify(history.state),
          header: document.querySelector("#header-path .header-path-text")?.textContent ?? "",
          back: document.getElementById("liveBtn")?.hidden === false,
          notice: document.getElementById("link-notice")?.hidden === false ? document.getElementById("link-notice")!.textContent : "",
          y: Math.round(window.scrollY),
          text: document.getElementById("content")?.innerText ?? "",
        })),
      );
    // The link in the middle of the window, then a wheel turn as a reader
    // scrolls, which pauses the cursor's scroll sync: the live preview has
    // a scroll of its own to come back to, and the click scrolls nothing.
    const scrollLive = async (selector: string) => {
      await page!.evaluate((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), selector);
      await page!.mouse.move(640, 360);
      await page!.mouse.wheel(0, 30);
      let y = -1;
      for (let last = -2; y !== last; await Bun.sleep(100)) {
        last = y;
        y = (await view()).y;
      }
      if (y < 300) throw new Error(`the live preview did not scroll: ${y}`);
      return y;
    };
    await setLines(linkDoc);
    await page!
      .waitForFunction(
        () => document.querySelector("#content h1")?.textContent === "Links" && document.getElementById("content")!.innerText.includes("missing"),
        null,
        { timeout: 15_000 },
      )
      .catch(() => {
        throw new Error("the page of links never rendered within 15000 ms");
      });
    const start = await view();

    // In place: the address is the page's own with no token in it, the
    // history entry holds the path alone, the header names the file and
    // offers the way back, and the file opens at its top. The browser's
    // own scroll restore is turned off for the live preview's entry (the
    // entries pushed from it copy the mode), so the restore measured below
    // is the page's: Chromium's lands by itself while the content is
    // unchanged, a browser that restores onto the linked document as
    // popstate ends would not.
    await page!.evaluate(() => (history.scrollRestoration = "manual"));
    const leftAt = await scrollLive('#content a[href="sibling.md"]');
    await page!.click('#content a[href="sibling.md"]', { timeout: 5_000 });
    await heading(page!, "Sibling", "a relative link");
    const sibling = await view();
    expect(page!.url()).toBe(url);
    expect(sibling.href).toBe(start.href);
    for (const s of [sibling.href, sibling.state]) expect(s).not.toContain(token.stored!);
    expect(sibling.length).toBe(start.length + 1);
    expect([sibling.header, sibling.back, sibling.y]).toEqual(["sibling.md", true, 0]);

    // Back is the live preview where it was scrolled, under its own name;
    // Forward retraces the link.
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back");
    await page!.waitForFunction((y) => Math.abs(window.scrollY - y) <= 2, leftAt, { timeout: 5_000 }).catch(async () => {
      throw new Error(`Back did not restore the live scroll ${leftAt}; it is at ${(await view()).y}`);
    });
    const returned = await view();
    expect([returned.header, returned.back]).toEqual(["doc.md", false]);
    await page!.goForward({ timeout: 10_000 });
    await heading(page!, "Sibling", "Forward");

    // A link to a section of the linked document scrolls to it in place,
    // with no history entry: one the browser added would read as the live
    // preview's, and Back would leave the linked document behind.
    const forward = await view();
    await page!.click('#content a[href="#deep-section"]', { timeout: 5_000 });
    await page!
      .waitForFunction(
        () => {
          const top = document.getElementById("deep-section")?.getBoundingClientRect().top ?? -1;
          return window.scrollY > 0 && top >= 0 && top < 120;
        },
        null,
        { timeout: 5_000 },
      )
      .catch(async () => {
        throw new Error(`the section of the linked document was never scrolled to: ${JSON.stringify(await view())}`);
      });
    await Bun.sleep(300);
    const inPlace = await view();
    expect([inPlace.header, inPlace.back, inPlace.href, inPlace.length, inPlace.state]).toEqual([
      "sibling.md", true, forward.href, forward.length, forward.state,
    ]);
    expect(inPlace.text).toContain("deep text");
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back after Forward");

    // The fragment is no part of the file's name, and the page scrolls to
    // the heading it names once the file has rendered.
    await page!.click('#content a[href="sibling.md#deep-section"]', { timeout: 5_000 });
    await heading(page!, "Sibling", "a link to a section");
    await page!
      .waitForFunction(
        () => {
          const top = document.getElementById("deep-section")?.getBoundingClientRect().top ?? -1;
          return window.scrollY > 0 && top >= 0 && top < 120;
        },
        null,
        { timeout: 5_000 },
      )
      .catch(async () => {
        throw new Error(`the linked section was never scrolled to; the page is at ${(await view()).y}`);
      });
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back from the section");

    // A name markdown-it percent-encodes is decoded once, as an image's is
    // (#47), and the keyboard opens a link as a click does.
    await page!.getByRole("link", { name: "cjk" }).press("Enter", { timeout: 5_000 });
    await heading(page!, "Notes CJK", "a non-ASCII name");
    expect((await view()).header).toBe("笔记 one.md");
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back from the non-ASCII name");

    // Inside a linked document, an image and a link resolve from its own
    // folder.
    const leftAgainAt = await scrollLive('#content a[href="sub/nested.md"]');
    await page!.click('#content a[href="sub/nested.md"]', { timeout: 5_000 });
    await heading(page!, "Nested", "a link into a folder");
    await page!
      .waitForFunction(
        () => {
          const img = document.querySelector<HTMLImageElement>("#content img");
          return !!img && img.complete && img.naturalWidth > 0;
        },
        null,
        { timeout: 10_000 },
      )
      .catch(() => {
        throw new Error("the linked document's image never loaded from its own folder within 10000 ms");
      });
    await page!.click('#content a[href="inner.md"]', { timeout: 5_000 });
    await heading(page!, "Inner", "a link inside a linked document");
    expect((await view()).header).toBe("sub/inner.md");

    // An edit made meanwhile reaches the page as the plugin's push and
    // leaves the linked document on screen.
    const pushes: number = await page!.evaluate(() => (window as any).__reloads.length);
    await setLines([...linkDoc, "", "edited while away"]);
    await page!.waitForFunction((n) => (window as any).__reloads.length > n, pushes, { timeout: 15_000 }).catch(() => {
      throw new Error("the edit's reload never reached the page within 15000 ms");
    });
    await Bun.sleep(500);
    const away = await view();
    expect(away.header).toBe("sub/inner.md");
    expect(away.text).toContain("inner body");
    expect(away.text).not.toContain("edited while away");

    // The way back, two documents deep, is the live preview with the edit,
    // its name and its scroll, at the address it always had.
    await page!.click("#liveBtn", { timeout: 5_000 });
    await heading(page!, "Links", "the way back");
    await page!
      .waitForFunction(() => document.getElementById("content")?.innerText.includes("edited while away"), null, { timeout: 15_000 })
      .catch(() => {
        throw new Error("the live preview did not show the edit within 15000 ms of the way back");
      });
    await page!.waitForFunction((y) => Math.abs(window.scrollY - y) <= 2, leftAgainAt, { timeout: 5_000 }).catch(async () => {
      throw new Error(`the way back did not restore the live scroll ${leftAgainAt}; it is at ${(await view()).y}`);
    });
    const home = await view();
    expect([home.header, home.back, home.href]).toEqual(["doc.md", false, start.href]);

    // A link that climbs above the asset root is a notice over the page
    // that stays, with no request and no history entry; one that names no
    // file is the same notice after the route's 404, the one 404 the run
    // expects.
    const asked: string[] = [];
    // The asset route alone: a late reload from the edit above reads
    // content.md and the name beside it.
    const ask = (r: Request) => {
      if (new URL(r.url()).pathname === "/__live/asset") asked.push(r.url());
    };
    page!.on("request", ask);
    await page!.click('#content a[href="../outside.md"]', { timeout: 5_000 });
    await page!.waitForSelector("#link-notice:not([hidden])", { timeout: 5_000 });
    const outside = await view();
    page!.off("request", ask);
    expect(outside.notice).toContain("outside the folder");
    expect([outside.header, outside.length, asked]).toEqual(["doc.md", home.length, []]);
    const before404 = badResponses.length;
    await page!.click('#content a[href="missing.md"]', { timeout: 5_000 });
    await page!
      .waitForFunction(() => document.getElementById("link-notice")?.textContent?.includes("no such file"), null, { timeout: 5_000 })
      .catch(async () => {
        throw new Error(`the missing link showed no notice within 5000 ms: ${JSON.stringify(await view())}`);
      });
    const missing = await view();
    expect([missing.header, missing.length]).toEqual(["doc.md", home.length]);
    expect(missing.text).toContain("edited while away");
    const expected404 = badResponses.splice(before404);
    expect(expected404).toHaveLength(1);
    expect(expected404[0]).toMatch(/^404 .*\/__live\/asset\?p=missing\.md&t=/);

    // A Markdown name that reaches another kind of file (DISGUISED) is a
    // notice too: the page renders none of them as Markdown, so the HTML
    // of the page or the XHTML document never runs in it.
    for (const [name] of DISGUISED) {
      const notice = `Cannot open ${name}: it is not a Markdown file.`;
      await page!.click(`#content a[href="${name}"]`, { timeout: 5_000 });
      await page!
        .waitForFunction((n) => document.getElementById("link-notice")?.textContent === n, notice, { timeout: 5_000 })
        .catch(async () => {
          throw new Error(`${name} showed no notice that it is not a Markdown file within 5000 ms: ${JSON.stringify(await view())}`);
        });
      const disguised = await view();
      expect([disguised.header, disguised.back, disguised.length]).toEqual(["doc.md", false, home.length]);
      expect(disguised.text).toContain("edited while away");
      expect(await page!.textContent("#content h1")).toBe("Links");
    }

    // Back while the live content is still on its way leaves the linked
    // document on screen, and a link in it still resolves from its folder
    // and keeps the live scroll to come back to: content.md is held until
    // that link has opened.
    const liveY = await scrollLive('#content a[href="sub/nested.md"]');
    await page!.click('#content a[href="sub/nested.md"]', { timeout: 5_000 });
    await heading(page!, "Nested", "a link into a folder again");
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const holding: Promise<void>[] = [];
    const isContent = (u: URL) => u.pathname === "/content.md";
    const hold = (r: Route) => {
      const passed = held.then(() => r.continue());
      holding.push(passed);
      return passed;
    };
    await page!.route(isContent, hold);
    try {
      await page!.goBack({ timeout: 10_000 });
      for (let waited = 0; holding.length === 0 && waited < 5_000; waited += 50) await Bun.sleep(50);
      if (holding.length === 0) throw new Error("Back never asked for content.md within 5000 ms");
      expect(await page!.textContent("#content h1")).toBe("Nested");
      await page!.click('#content a[href="inner.md"]', { timeout: 5_000 });
      await heading(page!, "Inner", "a link in the linked document while the return loads");
      expect((await view()).header).toBe("sub/inner.md");
    } finally {
      // Each held request passes before the route goes: one the route
      // still holds when it is removed is handled twice.
      release();
      await within(10_000, "passing the held requests", Promise.all(holding));
      await page!.unroute(isContent, hold);
    }
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back after a return that was loading");
    await page!.waitForFunction((y) => Math.abs(window.scrollY - y) <= 2, liveY, { timeout: 5_000 }).catch(async () => {
      throw new Error(`Back did not restore the live scroll ${liveY}; it is at ${(await view()).y}`);
    });

    // A raw-HTML href is read as the URL parser reads it: a backslash in a
    // relative path is a slash, so sub\nested.md opens sub/nested.md.
    await page!.locator("#content").getByRole("link", { name: "backslashed", exact: true }).click({ timeout: 5_000 });
    await heading(page!, "Nested", "a relative link written with a backslash");
    expect((await view()).header).toBe("sub/nested.md");
    await page!.goBack({ timeout: 10_000 });
    await heading(page!, "Links", "Back from the link written with a backslash");

    // Every other link keeps the browser's own handling, as on main: a file
    // of another kind, a URL, a path from the server's root or from another
    // host (in raw HTML too, behind a leading space or written with
    // backslashes, which the URL parser reads past), and a Markdown link
    // clicked with a modifier, or that names a target or a download. Each
    // leaves for its address, a navigation answered 204 so that the page
    // stays, or a download, and none goes through the asset route, carries
    // the token or changes the page or its history.
    const origin = new URL(url).origin;
    const failedFrom = failedRequests.length;
    const context = page!.context();
    const left: string[] = [];
    const leaving = (u: URL) =>
      u.hostname === "example.invalid" || (u.origin === origin && ["/page.html", "/sibling.md", "/abs/x.md"].includes(u.pathname));
    const leave = (r: Route) => {
      left.push(r.request().url());
      return r.fulfill({ status: 204, body: "" });
    };
    // A download's request passes no route, so the download names it.
    const downloaded = (d: Download) => {
      left.push(d.url());
      d.cancel().catch(() => {});
    };
    const popups: Page[] = [];
    const popup = (p: Page) => popups.push(p);
    const assetAsks: string[] = [];
    const askAsset = (r: Request) => {
      if (new URL(r.url()).pathname === "/__live/asset") assetAsks.push(r.url());
    };
    await context.route(leaving, leave);
    context.on("page", popup);
    page!.on("download", downloaded);
    page!.on("request", askAsset);
    try {
      const probes: [string, { modifiers?: ("ControlOrMeta" | "Shift")[] }, string][] = [
        ["page", {}, `${origin}/page.html`],
        ["web", {}, "https://example.invalid/far.md"],
        ["abs", {}, `${origin}/abs/x.md`],
        ["proto", {}, "http://example.invalid/proto.md"],
        ["spaced", {}, "http://example.invalid/spaced.md"],
        ["bs", {}, "http://example.invalid/bs.md"],
        ["blank", {}, `${origin}/sibling.md`],
        ["dl", {}, `${origin}/sibling.md?download`],
        ["sibling", { modifiers: ["ControlOrMeta"] }, `${origin}/sibling.md`],
        ["sibling", { modifiers: ["Shift"] }, `${origin}/sibling.md`],
      ];
      for (const [name, opts, to] of probes) {
        const what = `the link ${name}${opts.modifiers ? ` with ${opts.modifiers.join("+")}` : ""}`;
        const before = await view();
        const from = left.length;
        await page!.locator("#content").getByRole("link", { name, exact: true }).click({ timeout: 5_000, ...opts });
        for (let waited = 0; !left.slice(from).includes(to) && waited < 5_000; waited += 50) await Bun.sleep(50);
        if (!left.slice(from).includes(to)) {
          throw new Error(`${what} never left for ${to} within 5000 ms; it asked ${JSON.stringify(left.slice(from))}`);
        }
        const after = await view();
        expect([after.href, after.length, after.header, after.back]).toEqual([before.href, before.length, "doc.md", false]);
        expect(after.text).toContain("edited while away");
      }
      expect(assetAsks).toEqual([]);
      for (const u of left) expect(u).not.toContain(token.stored!);
      // A navigation answered 204 ends there, which Chromium reports as an
      // aborted request: those leave the failures the run reports.
      await Bun.sleep(300);
      for (let i = failedRequests.length - 1; i >= failedFrom; i--) {
        if (left.includes(failedRequests[i].split(" ")[0])) failedRequests.splice(i, 1);
      }
    } finally {
      page!.off("request", askAsset);
      page!.off("download", downloaded);
      context.off("page", popup);
      await context.unroute(leaving, leave);
      for (const p of popups) await within(10_000, "closing a page a link opened", p.close()).catch((e) => console.error(e.message));
    }

    // Nothing in an address chooses a file: a page opened with PR #39's
    // parameters, and a reload of a linked document, show the live preview.
    // A page of its own, since a reload ends this one's event stream.
    const fresh = await browser!.newPage();
    const freshErrors: string[] = [];
    fresh.on("pageerror", (e) => freshErrors.push(e.message));
    try {
      const assets: string[] = [];
      fresh.on("request", (r) => {
        if (new URL(r.url()).pathname === "/__live/asset") assets.push(r.url());
      });
      const addressed = new URL(url);
      addressed.searchParams.set("render", "sibling.md");
      addressed.searchParams.set("mode", "md");
      addressed.hash = "sibling.md";
      await fresh.goto(addressed.href, { timeout: 40_000 });
      // Connected once boot has finished, so whatever boot would do is done.
      await fresh.waitForSelector("#statusDot.connected", { timeout: 20_000 });
      await heading(fresh, "Links", "a page opened with a file in its address", 5_000);
      expect(assets).toEqual([]);
      await fresh.click('#content a[href="sibling.md"]', { timeout: 5_000 });
      await heading(fresh, "Sibling", "a relative link on a second page");
      await fresh.reload({ timeout: 40_000 });
      await fresh.waitForSelector("#statusDot.connected", { timeout: 20_000 });
      await heading(fresh, "Links", "a reload of a linked document", 5_000);
      expect(await fresh.evaluate(() => [history.state, document.getElementById("liveBtn")?.hidden])).toEqual([null, true]);
      // In a window narrow enough that the header grows a line, beside a
      // linked document's way back, a notice sits under the header, not
      // over its lower edge.
      await fresh.setViewportSize({ width: 480, height: 600 });
      await fresh.click('#content a[href="sibling.md"]', { timeout: 5_000 });
      await heading(fresh, "Sibling", "a relative link in a narrow window");
      await fresh.click('#content a[href="../up.md"]', { timeout: 5_000 });
      await fresh.waitForSelector("#link-notice:not([hidden])", { timeout: 5_000 });
      const placed = await fresh.evaluate(() => ({
        header: document.querySelector("header")!.getBoundingClientRect().bottom,
        notice: document.getElementById("link-notice")!.getBoundingClientRect().top,
      }));
      expect(placed.notice).toBeGreaterThanOrEqual(placed.header);
      // Narrower still, the way back keeps its arrow alone, so the header's
      // last control stays in the window.
      await fresh.setViewportSize({ width: 340, height: 600 });
      const fits = await fresh.evaluate(() => ({
        right: document.getElementById("themeBtn")!.getBoundingClientRect().right,
        width: document.documentElement.clientWidth,
        back: document.getElementById("liveBtn")!.getBoundingClientRect().width > 0,
      }));
      expect(fits.back).toBe(true);
      expect(fits.right).toBeLessThanOrEqual(fits.width);
      expect(freshErrors).toEqual([]);
    } finally {
      await within(10_000, "closing the second page", fresh.close()).catch((e) => console.error(e.message));
    }

    // A CDN library that failed to load, or answered 400 and up (a 503 on a
    // renderer dependency passed before), is a gate failure with its URL
    // named, not a flake to retry blind; a clean run has none (measured).
    expect(failedRequests).toEqual([]);
    expect(badResponses).toEqual([]);
    expect(pageErrors).toEqual([]);
    // An error in the plugin's edit path reached Neovim's stderr while the
    // page still updated; a clean run leaves stderr empty (measured).
    await Bun.sleep(300);
    expect(readText(errLog).trim()).toBe("");
  } catch (e) {
    // The failing assertion's own error, so its frame and stack stay the
    // ones a red run shows, with the diagnosis appended to its message.
    const err = e instanceof Error ? e : new Error(String(e));
    err.message = `${err.message}\n${await diagnosis()}`;
    throw err;
  }
}, 120_000);
