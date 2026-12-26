import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const inlineScript = html.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(inlineScript, "index.html must contain a closed inline game script");

class Element {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.className = "";
    this.textContent = "";
    this.value = "";
    this.disabled = false;
    this.listeners = new Map();
  }

  set innerHTML(value) {
    this.children = [];
    this.textContent = value;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(name, callback) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(callback);
    this.listeners.set(name, callbacks);
  }

  click() {
    if (this.disabled) return;
    this.onclick?.();
    for (const callback of this.listeners.get("click") || []) callback();
  }

  querySelector(selector) {
    if (selector === "input") return this.find((child) => child.tagName === "input");
    if (selector === "[data-host]") return this.find((child) => child.attributes["data-host"]);
    return null;
  }

  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const nested = child.find(predicate);
      if (nested) return nested;
    }
    return null;
  }
}

class Document {
  constructor() {
    this.app = new Element("div", this);
    this.status = new Element("p", this);
  }

  createElement(tagName) {
    return new Element(tagName, this);
  }

  getElementById(id) {
    return id === "app" ? this.app : id === "status" ? this.status : null;
  }
}

class PeerBus {
  constructor() {
    this.peers = new Map();
    this.nextId = 0;
  }

  createPeerClass({ failConstructor = false, failConnection = false, silentConnection = false } = {}) {
    const bus = this;
    return class FakePeer {
      constructor(id) {
        if (failConstructor) throw new Error("signaling service unavailable");
        this.id = id || `player-${++bus.nextId}`;
        this.handlers = new Map();
        this.destroyed = false;
        if (id && bus.peers.has(id)) {
          queueMicrotask(() => this.emit("error", { type: "unavailable-id" }));
          return;
        }
        bus.peers.set(this.id, this);
        queueMicrotask(() => this.emit("open", this.id));
      }

      on(event, callback) {
        const callbacks = this.handlers.get(event) || [];
        callbacks.push(callback);
        this.handlers.set(event, callbacks);
        return this;
      }

      emit(event, value) {
        for (const callback of this.handlers.get(event) || []) callback(value);
      }

      connect(id) {
        const target = bus.peers.get(id);
        const client = new FakeConnection();
        if (!target) {
          queueMicrotask(() => this.emit("error", { type: "peer-unavailable" }));
          return client;
        }
        const host = new FakeConnection();
        if (failConnection) {
          queueMicrotask(() => client.emit("error", { type: "webrtc" }));
          return client;
        }
        if (silentConnection) return client;
        client.other = host;
        host.other = client;
        target.emit("connection", host);
        queueMicrotask(() => {
          client.open = true;
          host.open = true;
          host.emit("open");
          client.emit("open");
        });
        return client;
      }

      destroy() {
        this.destroyed = true;
        if (bus.peers.get(this.id) === this) bus.peers.delete(this.id);
      }

      reconnect() {}
    };
  }
}

class FakeConnection {
  constructor() {
    this.handlers = new Map();
    this.open = false;
  }

  on(event, callback) {
    const callbacks = this.handlers.get(event) || [];
    callbacks.push(callback);
    this.handlers.set(event, callbacks);
    return this;
  }

  emit(event, value) {
    for (const callback of this.handlers.get(event) || []) callback(value);
  }

  send(value) {
    queueMicrotask(() => this.other.emit("data", value));
  }
}

function createPage({ search = "", peerClass, storage = new Map() } = {}) {
  const document = new Document();
  const scheduled = [];
  const schedule = (callback, delay) => {
    if (delay === 0) return setTimeout(callback, delay);
    const timer = { callback, delay, active: true };
    scheduled.push(timer);
    return timer;
  };
  const cancel = (timer) => {
    if (timer && typeof timer === "object" && "callback" in timer) timer.active = false;
    else clearTimeout(timer);
  };
  const location = {
    origin: "https://example.test",
    pathname: "/baby-bingo/",
    search,
    href: "https://example.test/baby-bingo/" + search,
    reload() {},
  };
  const localStorage = {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(key, value),
  };
  const context = {
    document,
    location,
    localStorage,
    URLSearchParams,
    URL,
    Math,
    Date,
    JSON,
    confirm: () => true,
    setTimeout: schedule,
    clearTimeout: cancel,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener() {},
    window: { setTimeout: schedule },
  };
  if (peerClass) context.Peer = peerClass;
  vm.runInNewContext(inlineScript, context, { filename: "index.html" });
  return {
    ...context,
    document,
    runTimeout(delay) {
      for (const timer of scheduled) {
        if (timer.active && timer.delay === delay) {
          timer.active = false;
          timer.callback();
        }
      }
    },
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 1));
  for (let i = 0; i < 8; i++) await yieldTurn();
}

test("host and player finish a round and announce a valid BINGO", async () => {
  const bus = new PeerBus();
  const Peer = bus.createPeerClass();
  const host = createPage({ peerClass: Peer });
  host.document.app.querySelector("[data-host]").click();
  await flush();

  const roomCode = host.document.app.find((element) => element.className === "word")?.textContent;
  assert.match(roomCode, /^[A-Z0-9]{5}$/);

  const player = createPage({ search: `?room=${roomCode}`, peerClass: Peer });
  const nameInput = player.document.app.querySelector("input");
  nameInput.value = "Ada";
  player.document.app.find((element) => element.tagName === "button").click();
  await flush();

  assert.equal(player.document.status.textContent, "Hi Ada!");
  assert.equal(player.document.app.find((element) => element.className === "grid").children.length, 30);
  assert.ok(host.document.app.find((element) => element.tagName === "button" && element.textContent.includes("Ada")));

  host.document.app.find((element) => element.tagName === "button" && element.textContent === "Start game").click();
  await flush();
  for (let i = 0; i < 40; i++) {
    host.document.app.find((element) => element.tagName === "button" && element.textContent === "Draw next word").click();
  }
  await flush();

  const grid = player.document.app.find((element) => element.className === "grid");
  for (const tile of grid.children.slice(5, 10)) tile.click();
  const bingo = player.document.app.find((element) => element.tagName === "button" && element.textContent === "Shout BINGO!");
  assert.equal(bingo.disabled, false);
  bingo.click();
  await flush();

  assert.ok(host.document.app.find((element) => element.className === "box" && element.textContent.includes("Ada")));
});

test("player reports a missing PeerJS library without throwing", () => {
  const player = createPage({ search: "?room=ABCDE" });
  player.document.app.querySelector("input").value = "Ada";

  assert.doesNotThrow(() => player.document.app.find((element) => element.tagName === "button").click());
  assert.match(player.document.status.textContent, /connection library did not load/i);
});

test("player reports a PeerJS startup exception", () => {
  const player = createPage({ search: "?room=ABCDE", peerClass: new PeerBus().createPeerClass({ failConstructor: true }) });
  player.document.app.querySelector("input").value = "Ada";

  assert.doesNotThrow(() => player.document.app.find((element) => element.tagName === "button").click());
  assert.match(player.document.status.textContent, /signaling service unavailable/i);
});

test("player explains when the room code does not resolve to a host", async () => {
  const player = createPage({ search: "?room=ABCDE", peerClass: new PeerBus().createPeerClass() });
  player.document.app.querySelector("input").value = "Ada";
  player.document.app.find((element) => element.tagName === "button").click();
  await flush();

  assert.match(player.document.status.textContent, /room ABCDE not found/i);
  assert.match(player.document.status.textContent, /keep the host online/i);
});

test("player reports a data-connection error instead of staying on connecting", async () => {
  const bus = new PeerBus();
  const Peer = bus.createPeerClass({ failConnection: true });
  const host = createPage({ peerClass: Peer });
  host.document.app.querySelector("[data-host]").click();
  await flush();
  const roomCode = host.document.app.find((element) => element.className === "word")?.textContent;

  const player = createPage({ search: `?room=${roomCode}`, peerClass: Peer });
  player.document.app.querySelector("input").value = "Ada";
  player.document.app.find((element) => element.tagName === "button").click();
  await flush();

  assert.match(player.document.status.textContent, /connection problem: webrtc/i);
});

test("player explains a connection that never opens or returns state", async () => {
  const bus = new PeerBus();
  const Peer = bus.createPeerClass({ silentConnection: true });
  const host = createPage({ peerClass: Peer });
  host.document.app.querySelector("[data-host]").click();
  await flush();
  const roomCode = host.document.app.find((element) => element.className === "word")?.textContent;

  const player = createPage({ search: `?room=${roomCode}`, peerClass: Peer });
  player.document.app.querySelector("input").value = "Ada";
  player.document.app.find((element) => element.tagName === "button").click();
  await flush();
  player.runTimeout(8000);

  assert.match(player.document.status.textContent, /still waiting for room/i);
});
