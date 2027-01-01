import { randomUUID } from 'node:crypto';

const ROOM_TTL_MS = 60 * 60 * 1000;
const INVITE_TTL_MS = 5 * 60 * 1000;
const MAX_TITLE_LENGTH = 60;
const MAX_TEXT_LENGTH = 500;
const MAX_MEMBERS = 16;
const MAX_MESSAGES = 100;
const MAX_ROOMS = 100;
const MAX_INVITES_PER_ROOM = 32;
const MAX_INVITES_TOTAL = 256;
const MAX_FIELD_LENGTH = 128;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.statusCode = status;
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireExactFields(body, fields) {
  const keys = Object.keys(body);
  if (keys.length !== fields.length) {
    fail(400, 'bad_request', 'Unexpected or missing fields');
  }
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) {
      fail(400, 'bad_request', `Missing field: ${field}`);
    }
  }
}

function parseBoundedText(value, field, maxLength) {
  if (typeof value !== 'string') {
    fail(400, 'bad_request', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    fail(400, 'bad_request', `${field} must be between 1 and ${maxLength} characters`);
  }
  return trimmed;
}

function parseId(value, field = 'id') {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FIELD_LENGTH) {
    fail(400, 'bad_request', `${field} must be a non-empty string`);
  }
  return value;
}

function parseBoolean(value, field) {
  if (typeof value !== 'boolean') {
    fail(400, 'bad_request', `${field} must be a boolean`);
  }
  return value;
}

function parseBoardCoordinate(value, field) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    fail(400, 'bad_request', `${field} must be an integer from 0 through 100`);
  }
  // Normalise negative zero so the stored position is always a plain number.
  return value + 0;
}

function publicRoom(room, selfId) {
  return {
    id: room.id,
    title: room.title,
    hostId: room.hostId,
    selfId,
    expiresAt: room.expiresAt,
    controllerId: room.controllerId,
    requests: room.requests.slice(),
    pointer: room.pointer ? { x: room.pointer.x, y: room.pointer.y } : null,
    members: room.members.map((member) => ({
      id: member.id,
      label: member.label,
      canChat: member.canChat,
    })),
    messages: room.messages.map((message) => ({
      id: message.id,
      memberId: message.memberId,
      text: message.text,
      at: message.at,
    })),
  };
}

export function createLiveRooms({
  scope,
  site = process.env.RETE_ROOM_SITE,
  now = Date.now,
  isParticipantEligible,
} = {}) {
  if (typeof scope !== 'function') {
    throw new TypeError('createLiveRooms requires a scope(member) function');
  }
  if (typeof now !== 'function') {
    throw new TypeError('createLiveRooms requires a now() function');
  }
  const eligibility = typeof isParticipantEligible === 'function' ? isParticipantEligible : null;

  // All state is private to this instance: no module-level state, no persisted
  // rooms, and nothing survives a restart.
  const roomMap = new Map();
  const inviteMap = new Map();

  function currentTime() {
    const time = now();
    if (typeof time !== 'number' || !Number.isFinite(time)) {
      throw new TypeError('now() must return a finite epoch millisecond number');
    }
    return time;
  }

  function identify(member) {
    const resolved = scope(member);
    if (!resolved || typeof resolved !== 'object') {
      fail(403, 'forbidden', 'Scope is not available');
    }
    const { configured, allowed, admin } = resolved;
    if (
      !configured ||
      typeof configured !== 'object' ||
      typeof configured.id !== 'string' ||
      configured.id.length === 0 ||
      configured.id.length > MAX_FIELD_LENGTH ||
      typeof configured.label !== 'string'
    ) {
      fail(403, 'forbidden', 'No configured identity for this member');
    }
    if (
      !allowed ||
      typeof allowed.has !== 'function' ||
      typeof site !== 'string' ||
      site.length === 0 ||
      !allowed.has(site)
    ) {
      fail(403, 'forbidden', 'Site is not enabled for this member');
    }
    return {
      id: configured.id,
      label: configured.label,
      admin: admin === true,
    };
  }

  function revokeInvites(roomId) {
    for (const [token, invite] of inviteMap) {
      if (invite.roomId === roomId) inviteMap.delete(token);
    }
  }

  function removeRoom(roomId) {
    roomMap.delete(roomId);
    revokeInvites(roomId);
  }

  function purge(time) {
    for (const [roomId, room] of roomMap) {
      if (room.expiresAt <= time) removeRoom(roomId);
    }
    for (const [token, invite] of inviteMap) {
      if (invite.expiresAt <= time || !roomMap.has(invite.roomId)) {
        inviteMap.delete(token);
      }
    }
  }

  function requireRoom(roomId) {
    const room = roomMap.get(roomId);
    if (!room) fail(404, 'not_found', 'Room not found');
    return room;
  }

  function findMember(room, memberId) {
    return room.members.find((member) => member.id === memberId) || null;
  }

  function requireMember(room, who) {
    const member = findMember(room, who.id);
    // Do not reveal whether a room exists to people outside it.
    if (!member) fail(404, 'not_found', 'Room not found');
    return member;
  }

  function requireHost(room, who) {
    requireMember(room, who);
    if (room.hostId !== who.id) {
      fail(403, 'forbidden', 'Only the host can do that');
    }
  }

  function countInvitesForRoom(roomId) {
    let count = 0;
    for (const invite of inviteMap.values()) {
      if (invite.roomId === roomId) count += 1;
    }
    return count;
  }

  function freshId() {
    return randomUUID();
  }

  function consoleSessionStats(member) {
    const unavailable = { groups: null, participants: null, guests: null };
    if (typeof site !== 'string' || site.length === 0) return unavailable;
    let access;
    try {
      access = scope(member);
    } catch {
      return unavailable;
    }
    if (!access || typeof access !== 'object') return unavailable;
    const { configured, allowed, admin } = access;
    if (
      admin !== true ||
      !configured ||
      typeof configured !== 'object' ||
      typeof configured.id !== 'string' ||
      configured.id.length === 0 ||
      configured.id.length > MAX_FIELD_LENGTH ||
      typeof configured.label !== 'string' ||
      !allowed ||
      typeof allowed.has !== 'function' ||
      !allowed.has(site)
    ) {
      return unavailable;
    }
    const time = currentTime();
    purge(time);
    const groups = roomMap.size;
    if (!eligibility) return { groups, participants: null, guests: null };
    const participantIds = new Set();
    for (const room of roomMap.values()) {
      for (const entry of room.members) participantIds.add(entry.id);
    }
    let participants = 0;
    for (const id of participantIds) {
      let eligible;
      try {
        eligible = eligibility(id, site, time);
      } catch {
        return { groups, participants: null, guests: null };
      }
      if (eligible === true) {
        participants += 1;
      } else if (eligible !== false) {
        return { groups, participants: null, guests: null };
      }
    }
    return { groups, participants, guests: null };
  }

  function rooms(member, body) {
    const who = identify(member);

    if (!isPlainObject(body)) {
      fail(400, 'bad_request', 'Body must be a JSON object');
    }
    const action = body.action;
    if (typeof action !== 'string') {
      fail(400, 'bad_request', 'action must be a string');
    }

    const time = currentTime();
    purge(time);

    switch (action) {
      case 'list': {
        requireExactFields(body, ['action']);
        const visible = [];
        for (const room of roomMap.values()) {
          if (findMember(room, who.id)) {
            visible.push(publicRoom(room, who.id));
          }
        }
        return { rooms: visible, canHost: who.admin };
      }

      case 'create': {
        requireExactFields(body, ['action', 'title']);
        if (!who.admin) fail(403, 'forbidden', 'Only an admin can create a room');
        const title = parseBoundedText(body.title, 'title', MAX_TITLE_LENGTH);
        if (roomMap.size >= MAX_ROOMS) {
          fail(429, 'rate_limited', 'Room limit reached');
        }
        let roomId = freshId();
        while (roomMap.has(roomId)) roomId = freshId();
        const room = {
          id: roomId,
          title,
          hostId: who.id,
          expiresAt: time + ROOM_TTL_MS,
          controllerId: who.id,
          requests: [],
          pointer: null,
          members: [{ id: who.id, label: who.label, canChat: true }],
          messages: [],
        };
        roomMap.set(roomId, room);
        return { room: publicRoom(room, who.id) };
      }

      case 'invite': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireHost(room, who);
        if (room.members.length >= MAX_MEMBERS) {
          fail(409, 'conflict', 'Room is full');
        }
        if (
          countInvitesForRoom(room.id) >= MAX_INVITES_PER_ROOM ||
          inviteMap.size >= MAX_INVITES_TOTAL
        ) {
          fail(429, 'rate_limited', 'Invite limit reached');
        }
        let token = freshId();
        while (inviteMap.has(token)) token = freshId();
        const expiresAt = time + INVITE_TTL_MS;
        inviteMap.set(token, { token, roomId: room.id, expiresAt });
        return {
          room: publicRoom(room, who.id),
          invite: token,
          expiresAt,
        };
      }

      case 'join': {
        requireExactFields(body, ['action', 'invite']);
        const token = parseId(body.invite, 'invite');
        const invite = inviteMap.get(token);
        if (!invite || invite.expiresAt <= time) {
          if (invite) inviteMap.delete(token);
          fail(404, 'not_found', 'Invite not found or expired');
        }
        const room = roomMap.get(invite.roomId);
        if (!room || room.expiresAt <= time) {
          inviteMap.delete(token);
          fail(404, 'not_found', 'Invite not found or expired');
        }
        const existing = findMember(room, who.id);
        if (!existing && room.members.length >= MAX_MEMBERS) {
          fail(409, 'conflict', 'Room is full');
        }
        // Single use: consuming the invite is atomic with a successful join.
        inviteMap.delete(token);
        if (!existing) {
          room.members.push({ id: who.id, label: who.label, canChat: false });
        }
        return { room: publicRoom(room, who.id) };
      }

      case 'chat': {
        requireExactFields(body, ['action', 'id', 'text']);
        const roomId = parseId(body.id);
        const text = parseBoundedText(body.text, 'text', MAX_TEXT_LENGTH);
        const room = requireRoom(roomId);
        const self = requireMember(room, who);
        if (!self.canChat) {
          fail(403, 'forbidden', 'You do not have permission to chat');
        }
        room.messages.push({
          id: freshId(),
          memberId: who.id,
          text,
          at: time,
        });
        if (room.messages.length > MAX_MESSAGES) {
          room.messages.splice(0, room.messages.length - MAX_MESSAGES);
        }
        return { room: publicRoom(room, who.id) };
      }

      case 'leave': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireMember(room, who);
        if (room.hostId === who.id) {
          removeRoom(room.id);
        } else {
          room.members = room.members.filter((entry) => entry.id !== who.id);
          room.requests = room.requests.filter((id) => id !== who.id);
          if (room.controllerId === who.id) {
            room.controllerId = room.hostId;
            room.pointer = null;
          }
          revokeInvites(room.id);
        }
        return { room: null };
      }

      case 'end': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireHost(room, who);
        removeRoom(room.id);
        return { room: null };
      }

      case 'permission': {
        requireExactFields(body, ['action', 'id', 'memberId', 'canChat']);
        const roomId = parseId(body.id);
        const targetId = parseId(body.memberId, 'memberId');
        const canChat = parseBoolean(body.canChat, 'canChat');
        const room = requireRoom(roomId);
        requireHost(room, who);
        if (targetId === room.hostId) {
          fail(400, 'bad_request', 'Host chat permission cannot be changed');
        }
        const target = findMember(room, targetId);
        if (!target) fail(404, 'not_found', 'Member not found');
        target.canChat = canChat;
        return { room: publicRoom(room, who.id) };
      }

      case 'remove': {
        requireExactFields(body, ['action', 'id', 'memberId']);
        const roomId = parseId(body.id);
        const targetId = parseId(body.memberId, 'memberId');
        const room = requireRoom(roomId);
        requireHost(room, who);
        if (targetId === room.hostId) {
          fail(400, 'bad_request', 'The host cannot be removed');
        }
        const target = findMember(room, targetId);
        if (!target) fail(404, 'not_found', 'Member not found');
        room.members = room.members.filter((entry) => entry.id !== targetId);
        room.requests = room.requests.filter((id) => id !== targetId);
        if (room.controllerId === targetId) {
          room.controllerId = room.hostId;
          room.pointer = null;
        }
        // Outstanding invites belong to the room and must not let a removed
        // member (or anyone holding an old link) back in.
        revokeInvites(room.id);
        return { room: publicRoom(room, who.id) };
      }

      case 'request-control': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireMember(room, who);
        if (who.id === room.hostId) {
          fail(409, 'conflict', 'The host already controls or can reclaim the floor');
        }
        if (room.controllerId === who.id) {
          fail(409, 'conflict', 'You already control the floor');
        }
        if (!room.requests.includes(who.id)) {
          room.requests.push(who.id);
        }
        return { room: publicRoom(room, who.id) };
      }

      case 'cancel-control': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireMember(room, who);
        let changed = false;
        if (room.requests.includes(who.id)) {
          room.requests = room.requests.filter((id) => id !== who.id);
          changed = true;
        }
        if (room.controllerId === who.id && who.id !== room.hostId) {
          room.controllerId = room.hostId;
          room.pointer = null;
          changed = true;
        }
        if (!changed) {
          fail(409, 'conflict', 'No pending request or control to cancel');
        }
        return { room: publicRoom(room, who.id) };
      }

      case 'grant-control': {
        requireExactFields(body, ['action', 'id', 'memberId']);
        const roomId = parseId(body.id);
        const targetId = parseId(body.memberId, 'memberId');
        const room = requireRoom(roomId);
        requireHost(room, who);
        if (!findMember(room, targetId)) fail(404, 'not_found', 'Member not found');
        if (targetId === room.hostId || !room.requests.includes(targetId)) {
          fail(409, 'conflict', 'Member has no pending control request');
        }
        room.requests = room.requests.filter((id) => id !== targetId);
        room.controllerId = targetId;
        room.pointer = null;
        return { room: publicRoom(room, who.id) };
      }

      case 'deny-control': {
        requireExactFields(body, ['action', 'id', 'memberId']);
        const roomId = parseId(body.id);
        const targetId = parseId(body.memberId, 'memberId');
        const room = requireRoom(roomId);
        requireHost(room, who);
        if (!findMember(room, targetId)) fail(404, 'not_found', 'Member not found');
        if (!room.requests.includes(targetId)) {
          fail(409, 'conflict', 'Member has no pending control request');
        }
        room.requests = room.requests.filter((id) => id !== targetId);
        return { room: publicRoom(room, who.id) };
      }

      case 'reclaim-control': {
        requireExactFields(body, ['action', 'id']);
        const roomId = parseId(body.id);
        const room = requireRoom(roomId);
        requireHost(room, who);
        room.requests = room.requests.filter((id) => id !== room.hostId);
        room.controllerId = room.hostId;
        room.pointer = null;
        return { room: publicRoom(room, who.id) };
      }

      case 'point': {
        requireExactFields(body, ['action', 'id', 'x', 'y']);
        const roomId = parseId(body.id);
        const x = parseBoardCoordinate(body.x, 'x');
        const y = parseBoardCoordinate(body.y, 'y');
        const room = requireRoom(roomId);
        requireMember(room, who);
        if (room.controllerId !== who.id) {
          fail(403, 'forbidden', 'Only the active controller can point');
        }
        room.pointer = { x, y };
        return { room: publicRoom(room, who.id) };
      }

      default:
        fail(400, 'bad_request', 'Unknown action');
    }
  }

  rooms.consoleSessionStats = consoleSessionStats;
  return rooms;
}
