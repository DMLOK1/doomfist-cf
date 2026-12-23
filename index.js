// ==========================================================
// DOOMFIST OW1 — CLOUDFLARE WORKERS + DURABLE OBJECTS RELAY
// Free Tier (No Credit Card!) — Western Europe Low-Latency Hub (weur)
// 100% Compatible with world.gd (v9) — No Godot code changes needed!
// ==========================================================
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 8;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const HUB_NAME = "EU-DOOMFIST-HUB-V3";

export default {
  async fetch(request, env) {
    const id = env.RELAY.idFromName(HUB_NAME);
    const stub = env.RELAY.get(id, { locationHint: "weur" });

    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      const edgeColo = request.cf?.colo || "UNKNOWN";
      const country = request.cf?.country || "UNKNOWN";
      const infoRes = await stub.fetch("https://internal/info");
      const infoText = await infoRes.text();
      return new Response(
        `Doomfist Cloudflare Relay OK\nYour Edge (Worker): ${edgeColo} (${country})\n${infoText}`,
        { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }

    return stub.fetch(request);
  }
};

export class RoomRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rooms = new Map();
    this.hydrated = false;
  }

  _hydrateIfNeeded() {
    if (this.hydrated) return;
    this.hydrated = true;
    this.rooms.clear();

    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.roomCode || !att.peerId) continue;

      let room = this.rooms.get(att.roomCode);
      if (!room) {
        room = {
          code: att.roomCode,
          mapId: Number.isInteger(att.mapId) ? att.mapId : 2,
          inf: Boolean(att.inf),
          nextId: 2,
          players: new Map()
        };
        this.rooms.set(att.roomCode, room);
      }
      room.players.set(att.peerId, {
        ws,
        name: att.name || `PLAYER_${att.peerId}`,
        kills: Number(att.kills || 0),
        deaths: Number(att.deaths || 0),
        spawn_idx: Number(att.spawn_idx || 0)
      });
      if (att.peerId >= room.nextId) {
        room.nextId = att.peerId + 1;
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/info") {
      this._hydrateIfNeeded();
      let doColo = "UNKNOWN";
      try {
        const tr = await fetch("https://www.cloudflare.com/cdn-cgi/trace");
        const txt = await tr.text();
        const m = txt.match(/colo=([A-Z0-9]+)/);
        if (m) doColo = m[1];
      } catch {
        doColo = "FETCH_ERR";
      }
      return new Response(
        `Room Server (Durable Object): ${doColo}\nHub ID: ${HUB_NAME}\nActive Rooms: ${this.rooms.size}\n`
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      roomCode: null,
      peerId: null,
      name: "",
      kills: 0,
      deaths: 0,
      spawn_idx: 0,
      mapId: 2,
      inf: false
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  _saveAttachment(ws, room, peerId, p) {
    ws.serializeAttachment({
      roomCode: room ? room.code : null,
      peerId: peerId || null,
      name: p ? p.name : "",
      kills: p ? p.kills : 0,
      deaths: p ? p.deaths : 0,
      spawn_idx: p ? p.spawn_idx : 0,
      mapId: room ? room.mapId : 2,
      inf: room ? room.inf : false
    });
  }

  _makeRoomCode() {
    for (let tries = 0; tries < 50; tries++) {
      let code = "";
      for (let i = 0; i < 4; i++) {
        code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return String(Math.floor(1000 + Math.random() * 9000));
  }

  _getNextSpawnIdx(room) {
    const used = new Set();
    for (const p of room.players.values()) used.add(p.spawn_idx);
    for (let i = 0; i < MAX_PLAYERS; i++) {
      if (!used.has(i)) return i;
    }
    return room.players.size % MAX_PLAYERS;
  }

  _serializePlayers(room) {
    const out = {};
    for (const [id, p] of room.players.entries()) {
      out[String(id)] = {
        name: p.name,
        kills: p.kills,
        deaths: p.deaths,
        spawn_idx: p.spawn_idx
      };
    }
    return out;
  }

  _safeSend(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      // Socket already closed
    }
  }

  _broadcast(room, obj, excludeId = null) {
    const raw = JSON.stringify(obj);
    for (const [id, p] of room.players.entries()) {
      if (id !== excludeId) {
        try {
          p.ws.send(raw);
        } catch {
          // Ignore broken sockets
        }
      }
    }
  }

  _leaveCurrentRoom(ws) {
    const att = ws.deserializeAttachment();
    if (!att || !att.roomCode) return;

    const room = this.rooms.get(att.roomCode);
    const peerId = att.peerId;
    this._saveAttachment(ws, null, null, null);

    if (!room || !room.players.has(peerId)) return;
    const leftPlayer = room.players.get(peerId);
    room.players.delete(peerId);

    if (room.players.size === 0) {
      this.rooms.delete(room.code);
    } else {
      this._broadcast(room, { t: "player_left", id: peerId, name: leftPlayer.name });
    }
  }

  async webSocketMessage(ws, message) {
    this._hydrateIfNeeded();

    let msg;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== "string") return;

    // 1. Ping/Pong
    if (msg.t === "ping") {
      this._safeSend(ws, { t: "pong", ts: msg.ts || 0 });
      return;
    }

    // 2. Create Room
    if (msg.t === "create") {
      this._leaveCurrentRoom(ws);
      const code = this._makeRoomCode();
      const name = String(msg.name || "HOST").trim().slice(0, 16) || "HOST";
      const mapId = Number.isInteger(msg.map_id) ? msg.map_id : 2;
      const inf = Boolean(msg.inf);

      const room = {
        code,
        mapId,
        inf,
        nextId: 2,
        players: new Map()
      };
      const pObj = { ws, name, kills: 0, deaths: 0, spawn_idx: 0 };
      room.players.set(1, pObj);
      this.rooms.set(code, room);
      this._saveAttachment(ws, room, 1, pObj);

      this._safeSend(ws, {
        t: "room_created",
        code,
        id: 1,
        map_id: mapId,
        inf,
        spawn_idx: 0,
        players: this._serializePlayers(room)
      });
      return;
    }

    // 3. Join Room
    if (msg.t === "join") {
      this._leaveCurrentRoom(ws);
      const code = String(msg.code || "").trim().toUpperCase();
      const room = this.rooms.get(code);
      if (!room) {
        this._safeSend(ws, { t: "err", msg: `ROOM "${code}" NOT FOUND!` });
        return;
      }
      if (room.players.size >= MAX_PLAYERS) {
        this._safeSend(ws, { t: "err", msg: "ROOM IS FULL (MAX 8 PLAYERS)!" });
        return;
      }

      const id = room.nextId++;
      const name = String(msg.name || `PLAYER_${id}`).trim().slice(0, 16) || `PLAYER_${id}`;
      const spawn_idx = this._getNextSpawnIdx(room);
      const pObj = { ws, name, kills: 0, deaths: 0, spawn_idx };
      room.players.set(id, pObj);
      this._saveAttachment(ws, room, id, pObj);

      this._safeSend(ws, {
        t: "room_joined",
        code,
        id,
        map_id: room.mapId,
        inf: room.inf,
        spawn_idx,
        players: this._serializePlayers(room)
      });
      this._broadcast(room, { t: "player_joined", id, name, spawn_idx }, id);
      return;
    }

    const att = ws.deserializeAttachment();
    if (!att || !att.roomCode) return;
    const room = this.rooms.get(att.roomCode);
    if (!room) return;
    const senderId = att.peerId;

    // 4. State Sync (30Hz)
    if (msg.t === "st") {
      msg.from = senderId;
      this._broadcast(room, msg, senderId);
      return;
    }

    // 5. Visual Actions
    if (msg.t === "act") {
      msg.from = senderId;
      this._broadcast(room, msg, senderId);
      return;
    }

    // 6. Combat Events
    if (msg.t === "cbt") {
      const target = room.players.get(Number(msg.to));
      if (target) {
        this._safeSend(target.ws, { t: "cbt", from: senderId, e: msg.e, d: msg.d || {} });
      }
      return;
    }

    // 7. Wall-Slam Bonus
    if (msg.t === "ws") {
      const attacker = room.players.get(Number(msg.to));
      if (attacker) {
        this._safeSend(attacker.ws, { t: "ws", from: senderId, dmg: Number(msg.dmg || 0) });
      }
      return;
    }

    // 8. Death & Scoreboard
    if (msg.t === "die") {
      const victimId = senderId;
      const killerId = Number(msg.killer || 0);
      const victim = room.players.get(victimId);
      if (victim) {
        victim.deaths += 1;
        this._saveAttachment(victim.ws, room, victimId, victim);
      }
      if (killerId > 0 && killerId !== victimId && room.players.has(killerId)) {
        const killer = room.players.get(killerId);
        killer.kills += 1;
        this._saveAttachment(killer.ws, room, killerId, killer);
      }
      this._broadcast(room, {
        t: "score",
        players: this._serializePlayers(room),
        killer: killerId,
        victim: victimId
      });
    }
  }

  async webSocketClose(ws) {
    this._hydrateIfNeeded();
    this._leaveCurrentRoom(ws);
  }

  async webSocketError(ws) {
    this._hydrateIfNeeded();
    this._leaveCurrentRoom(ws);
  }
}
