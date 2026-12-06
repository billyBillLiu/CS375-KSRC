import { randomUUID } from 'node:crypto';
import {
    abandonRound, claimRetainedChi, createRound, discard, drawBack, drawFront, pauseRound, resumeRound, submitClaim,
} from '../game/engine.js';
import { createGameView } from '../game/view.js';
import {
    DEMO_BOT_NAMES, DEMO_PRESENTER_SEAT, createDemoRound, findDemoDiscardHint, playDemoBots,
} from '../game/demo.js';
import { MAX_NAME_LENGTH, RECONNECT_HOLD_MS, SEAT_COUNT, SERVER_MESSAGES, createMessage } from '../../../shared/protocol.js';

// Pause between demo bot actions so an audience can follow each move.
const DEMO_STEP_MS = 900;
const MOVE_TIMEOUT_MS = 45000;
const NO_ACTIONS = Object.freeze({ drawFront: false, drawBack: false, discard: false, claim: null, pass: false });

// Thrown for requests the player cannot make; the message is sent back as an error.
export class RoomError extends Error {}

// In-memory rooms with four seats. The server binds each socket to its seat;
// clients never say which seat they are acting for. Each seat also has a private
// token so its player can reclaim it after a dropped connection.
export function createRoomManager({
    createGame = createRound, createDemo = createDemoRound, now = Date.now, setTimer = setTimeout,
    clearTimer = clearTimeout, sessionDatabase = null,
} = {}) {
    const sockets = new Set();
    const rooms = new Map();
    const membershipBySocket = new Map(); // socket -> { room, seat }
    let nextRoomId = 1;

    function recordSession(room) {
        if (!sessionDatabase) return;
        const timestamp = new Date(now()).toISOString();
        for (const participant of room.session.participants) {
            const player = room.seats.find((seat) => seat?.participantId === participant.id);
            participant.connected = Boolean(player?.socket);
            if (!player && !participant.leftAt) participant.leftAt = timestamp;
        }
        if (room.round) {
            let round = room.session.rounds.find((entry) => entry.id === room.roundId);
            if (!round) {
                round = {
                    id: room.roundId, startedAt: timestamp, endedAt: null,
                    endReason: null, winnerSeat: null,
                    participantIds: room.seats.map((seat) => seat.participantId),
                };
                room.session.rounds.push(round);
            }
            if (room.round.phase === 'over' && !round.endedAt) {
                round.endedAt = timestamp;
                round.endReason = room.round.endReason;
                round.winnerSeat = room.round.winner;
                round.score = room.round.score ?? null;
            }
        }
        if (room.seats.every((seat) => seat === null) && !room.session.endedAt) {
            room.session.endedAt = timestamp;
            room.session.endReason = 'room_empty';
        }
        // Persist lifecycle changes only, never wall order, hands or resume tokens.
        const serialized = JSON.stringify(room.session);
        if (serialized !== room.lastSavedSession) {
            room.lastSavedSession = serialized;
            sessionDatabase.save(JSON.parse(serialized));
        }
    }

    function send(socket, type, payload) {
        socket.send(createMessage(type, payload));
    }

    function roomSummaries() {
        return [...rooms.values()].filter((room) => !room.round && !room.demo).map((room) => ({
            id: room.id,
            playerNames: room.seats.filter(Boolean).map((seat) => seat.name),
            isFull: !room.seats.includes(null),
        }));
    }

    function broadcastRoomList(timedOutSockets = []) {
        const payload = { rooms: roomSummaries() };
        for (const socket of sockets) {
            if (!membershipBySocket.has(socket)) {
                send(socket, SERVER_MESSAGES.ROOM_LIST, timedOutSockets.includes(socket)
                    ? { ...payload, notice: 'Your turn timed out. The round ended.' } : payload);
            }
        }
    }

    // The token goes only to its own seat; notice explains why a round ended.
    function broadcastRoomState(room, notice = null) {
        recordSession(room);
        const seats = room.seats.map((seat) => seat && { name: seat.name, ready: seat.ready });
        room.seats.forEach((seat, index) => {
            if (!seat?.socket) return;
            send(seat.socket, SERVER_MESSAGES.ROOM_STATE, {
                roomId: room.id, you: index, seats, roundId: room.roundId ?? null, token: seat.token, notice,
            });
        });
    }

    function heldSeats(room) {
        const held = [];
        room.seats.forEach((player, seat) => {
            if (!player || player.reconnectDeadline === null) return;
            const entry = { seat, name: player.name, reconnectDeadline: player.reconnectDeadline };
            if (player.socket) entry.inactive = true;
            held.push(entry);
        });
        return held;
    }

    function isPaused(room) {
        return Boolean(room.round) && heldSeats(room).length > 0;
    }

    function clearMoveTimer(room) {
        clearTimer(room.moveTimer);
        room.moveTimer = null;
    }

    function updateMoveTimer(room, paused) {
        const { currentSeat, phase } = room.round;
        const player = room.seats[currentSeat];
        if (paused || !['drawFront', 'drawBack', 'discard'].includes(phase) || !player?.socket || player.socket.isBot) {
            clearMoveTimer(room);
        } else if (room.moveTimer === null) {
            const timer = setTimer(() => {
                if (room.moveTimer !== timer) return;
                holdSeat(room, player);
            }, MOVE_TIMEOUT_MS);
            room.moveTimer = timer;
            timer?.unref?.();
        }
    }

    function broadcastSnapshots(room) {
        recordSession(room);
        const serverNow = now();
        const waitingFor = heldSeats(room);
        updateMoveTimer(room, waitingFor.length > 0);
        room.seats.forEach((seat, index) => {
            if (!seat?.socket) return;
            const view = createGameView(room.round, index, serverNow);
            if (waitingFor.length > 0) view.legalActions = NO_ACTIONS;
            if (room.demo && index === DEMO_PRESENTER_SEAT) view.demoHintTileId = findDemoDiscardHint(room.round);
            send(seat.socket, SERVER_MESSAGES.SNAPSHOT, { roomId: room.id, roundId: room.roundId, ...view, waitingFor });
        });
        if (room.demo) scheduleDemoStep(room);
    }

    function scheduleDemoStep(room) {
        if (room.demoTimer || !room.round || room.round.phase === 'over' || isPaused(room)) return;
        room.demoTimer = setTimer(() => {
            room.demoTimer = null;
            if (rooms.get(room.id) !== room || !room.round || isPaused(room)) return;
            if (playDemoBots(room.round)) broadcastSnapshots(room);
        }, DEMO_STEP_MS);
        room.demoTimer?.unref?.();
    }

    // Closes a room with no human players left. Demo bots have no browser, so they do not count.
    function closeIfNoPlayers(room) {
        if (!room.seats.every((seat) => seat === null || seat.socket?.isBot)) return false;
        room.seats.fill(null);
        clearMoveTimer(room);
        recordSession(room);
        clearTimer(room.demoTimer);
        rooms.delete(room.id);
        return true;
    }

    function membershipOf(socket) {
        const membership = membershipBySocket.get(socket);
        if (!membership) throw new RoomError('not in a room');
        return membership;
    }

    function takeSeat(socket, room, name) {
        if (membershipBySocket.has(socket)) throw new RoomError('already in a room');
        if (room.round) throw new RoomError('round has already started');
        const seat = room.seats.indexOf(null);
        if (seat === -1) throw new RoomError('room is full');
        room.seats[seat] = {
            participantId: randomUUID(), socket, name: cleanName(name, seat), ready: false,
            token: randomUUID(), reconnectDeadline: null, holdTimer: null,
        };
        const player = room.seats[seat];
        room.session.participants.push({
            id: player.participantId, playerId: socket.playerId ?? null, seat, name: player.name,
            joinedAt: new Date(now()).toISOString(), connected: true, leftAt: null,
        });
        membershipBySocket.set(socket, { room, seat });
        broadcastRoomState(room);
        broadcastRoomList();
    }

    function addConnection(socket) {
        sockets.add(socket);
    }

    function listRooms(socket) {
        send(socket, SERVER_MESSAGES.ROOM_LIST, { rooms: roomSummaries() });
    }

    function openRoom() {
        const room = { id: String(nextRoomId++), seats: Array(SEAT_COUNT).fill(null), moveTimer: null };
        room.session = {
            id: randomUUID(), roomCode: room.id, startedAt: new Date(now()).toISOString(),
            endedAt: null, endReason: null, participants: [], rounds: [],
        };
        rooms.set(room.id, room);
        return room;
    }

    function createRoom(socket, name) {
        if (membershipBySocket.has(socket)) throw new RoomError('already in a room');
        takeSeat(socket, openRoom(), name);
    }

    // A private room where this player (seat 0, the scripted presenter seat) is joined
    // by three bots that ready up one at a time; the scripted round starts once the
    // presenter is ready too. It never appears in the room list.
    function createDemoRoom(socket, name) {
        if (membershipBySocket.has(socket)) throw new RoomError('already in a room');
        const room = openRoom();
        room.demo = true;
        takeSeat(socket, room, name);
        scheduleDemoBotJoin(room);
    }

    function scheduleDemoBotJoin(room) {
        room.demoTimer = setTimer(() => {
            room.demoTimer = null;
            if (rooms.get(room.id) !== room || room.round) return;
            const seat = room.seats.indexOf(null);
            const botName = DEMO_BOT_NAMES[seat - 1];
            room.seats[seat] = {
                participantId: randomUUID(), socket: { isBot: true, readyState: 1, send() {} }, name: botName,
                ready: true, token: randomUUID(), reconnectDeadline: null, holdTimer: null,
            };
            room.session.participants.push({
                id: room.seats[seat].participantId, playerId: null, seat, name: botName,
                joinedAt: new Date(now()).toISOString(), connected: true, leftAt: null,
            });
            if (room.seats.includes(null)) scheduleDemoBotJoin(room);
            startRoundIfAllReady(room);
        }, DEMO_STEP_MS);
        room.demoTimer?.unref?.();
    }

    function joinRoom(socket, roomId, name) {
        const room = rooms.get(String(roomId));
        if (!room) throw new RoomError('no such room');
        if (room.demo) throw new RoomError('that is a private demo room');
        takeSeat(socket, room, name);
    }

    function isPresent(player) {
        return player.socket?.isBot || (sockets.has(player.socket)
            && (player.socket.readyState === undefined || player.socket.readyState === 1));
    }

    function startRoundIfAllReady(room) {
        if (room.seats.every((player) => player?.ready && isPresent(player))) {
            room.roundId = randomUUID();
            room.actionResults = new Map();
            room.round = (room.demo ? createDemo : createGame)({ onChange: () => broadcastSnapshots(room) });
        }
        broadcastRoomState(room);
        if (room.round) {
            broadcastSnapshots(room);
            broadcastRoomList();
        }
    }

    function setReady(socket, ready) {
        const { room, seat } = membershipOf(socket);
        if (room.round) throw new RoomError('round has already started');
        room.seats[seat].ready = ready === true;
        startRoundIfAllReady(room);
    }

    function leaveRoom(socket) {
        const { room, seat } = membershipOf(socket);
        clearTimer(room.seats[seat].holdTimer);
        if (room.round && room.round.phase !== 'over') {
            abandonRound(room.round, 'player_left');
            recordSession(room);
        }
        room.seats[seat] = null;
        membershipBySocket.delete(socket);
        recordSession(room);
        // Held seats keep the room alive until they reconnect or expire.
        if (!closeIfNoPlayers(room)) {
            broadcastRoomState(room);
            if (room.round) broadcastSnapshots(room);
        }
        broadcastRoomList();
    }

    // Always replies with ACTION_RESULT so the client can clear its pending request.
    function playerAction(socket, payload) {
        const { requestId } = payload;
        if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) {
            throw new RoomError('action needs a request ID');
        }
        let result;
        try {
            const { room, seat } = membershipOf(socket);
            if (!room.round) throw new RoomError('no round in progress');
            if (payload.roundId !== room.roundId) throw new RoomError('that action is for an earlier round');
            if (isPaused(room)) throw new RoomError('waiting for a player to return');
            // ponytail: one map per round; it grows by one entry per action and is dropped with the round.
            const previous = room.actionResults.get(`${seat}:${requestId}`);
            if (previous) {
                send(socket, SERVER_MESSAGES.ACTION_RESULT, previous);
                return;
            }
            try {
                applyAction(room.round, seat, payload);
                result = { requestId, accepted: true };
            } catch (error) {
                if (error instanceof RoomError) throw error;
                // The engine validates before changing state, so a rejected action changes nothing.
                result = { requestId, accepted: false, reason: error.message };
            }
            room.actionResults.set(`${seat}:${requestId}`, result);
            send(socket, SERVER_MESSAGES.ACTION_RESULT, result);
            if (result.accepted) {
                clearMoveTimer(room);
                broadcastSnapshots(room);
            }
        } catch (error) {
            if (!(error instanceof RoomError)) throw error;
            send(socket, SERVER_MESSAGES.ACTION_RESULT, { requestId, accepted: false, reason: error.message });
        }
    }

    // During a live round the seat is held and play pauses; elsewhere the seat is freed.
    function removeConnection(socket) {
        const membership = membershipBySocket.get(socket);
        if (membership && membership.room.round && membership.room.round.phase !== 'over') {
            const player = membership.room.seats[membership.seat];
            membershipBySocket.delete(socket);
            player.socket = null;
            holdSeat(membership.room, player);
        } else if (membership) leaveRoom(socket);
        sockets.delete(socket);
    }

    function holdSeat(room, player) {
        // Dropping the connection during an AFK hold keeps its original deadline.
        if (player.reconnectDeadline === null) {
            player.reconnectDeadline = now() + RECONNECT_HOLD_MS;
            player.holdTimer = setTimer(() => expireHold(room, player), RECONNECT_HOLD_MS);
            player.holdTimer?.unref?.();
        }
        pauseRound(room.round);
        broadcastSnapshots(room);
    }

    // The earliest expired hold ends the round for everyone.
    function expireHold(room, player) {
        if (!room.seats.includes(player) || player.reconnectDeadline === null) return;
        const departed = room.seats.filter((seat) => seat && seat.reconnectDeadline !== null);
        for (const seat of departed) {
            clearTimer(seat.holdTimer);
            if (seat.socket) membershipBySocket.delete(seat.socket);
        }
        room.seats = room.seats.map((seat) => (departed.includes(seat) ? null : seat));
        if (room.round) abandonRound(room.round, player.socket ? 'player_inactive' : 'player_disconnected');
        recordSession(room);
        room.round = null;
        room.roundId = null;
        room.actionResults = null;
        for (const seat of room.seats) if (seat) seat.ready = false;
        if (!closeIfNoPlayers(room)) {
            const names = departed.map((seat) => seat.name).join(', ');
            const reason = departed.some((seat) => seat.socket) ? 'did not return' : 'did not reconnect';
            broadcastRoomState(room, `${names} ${reason}, so the round ended.`);
        }
        broadcastRoomList(departed.map((seat) => seat.socket));
    }

    // Reattaches a socket to the seat its token belongs to. A newer tab replaces an older one.
    function resumeSeat(socket, roomId, token) {
        const room = rooms.get(String(roomId));
        const seat = typeof token === 'string' && room ? room.seats.findIndex((player) => player?.token === token) : -1;
        if (seat === -1) throw new RoomError('that seat is no longer held');
        const player = room.seats[seat];
        if (membershipBySocket.has(socket) && (player.socket !== socket || player.reconnectDeadline === null)) {
            throw new RoomError('already in a room');
        }
        if (player.reconnectDeadline !== null && now() >= player.reconnectDeadline) {
            expireHold(room, player);
            throw new RoomError('that seat is no longer held');
        }
        if (player.socket && player.socket !== socket) {
            membershipBySocket.delete(player.socket);
            listRooms(player.socket);
            send(player.socket, SERVER_MESSAGES.ERROR, { reason: 'this seat was opened in another tab' });
        }
        clearTimer(player.holdTimer);
        player.holdTimer = null;
        player.reconnectDeadline = null;
        player.socket = socket;
        membershipBySocket.set(socket, { room, seat });
        if (room.round && !isPaused(room)) resumeRound(room.round);
        broadcastRoomState(room);
        if (room.round) broadcastSnapshots(room);
    }

    return {
        addConnection, removeConnection, listRooms, createRoom, createDemoRoom, joinRoom, resumeSeat, setReady, leaveRoom,
        playerAction,
    };
}

function applyAction(state, seat, { kind, tileId, windowId }) {
    switch (kind) {
        case 'drawFront':
            return drawFront(state, seat);
        case 'drawBack':
            return drawBack(state, seat);
        case 'discard':
            return discard(state, seat, tileId);
        case 'pass':
            return submitClaim(state, seat, windowId, 'pass');
        case 'claim':
            // Outside the claim window, the only claim is a retained Chi on this player's turn.
            if (state.phase === 'claims') return submitClaim(state, seat, windowId, 'claim');
            return claimRetainedChi(state, seat, windowId);
        default:
            throw new RoomError(`unknown action ${kind}`);
    }
}

function cleanName(name, seat) {
    const cleaned = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '';
    return cleaned || `Player ${seat + 1}`;
}
