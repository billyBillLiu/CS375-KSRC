import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimRetainedChi, discard, drawBack, drawFront, submitClaim } from '../src/game/engine.js';
import {
    DEMO_PRESENTER_SEAT, buildDemoWall, createDemoRound, findDemoDiscardHint, playDemoBots,
} from '../src/game/demo.js';
import { getBestClaim } from '../src/game/rules.js';

const NO_TIMERS = { now: () => 0, setTimeout: () => null, clearTimeout() {} };
const ME = DEMO_PRESENTER_SEAT;

function faceCount(faces, face) {
    return faces.filter((entry) => entry === face).length;
}

function runBots(state) {
    let steps = 0;
    while (playDemoBots(state)) {
        assert.ok(++steps < 200, 'bots stop when it is the presenter\'s move');
    }
}

function discardFace(state, face) {
    const tile = state.players[ME].concealed.find((entry) => entry.tileId === face);
    assert.ok(tile, `presenter holds ${face}`);
    assert.equal(findDemoDiscardHint(state), tile.id, `the hint marks ${face}`);
    discard(state, ME, tile.id);
    assert.equal(findDemoDiscardHint(state), null, 'no hint outside the presenter\'s discard');
}

function claim(state, expectedKind) {
    assert.equal(getBestClaim(state, ME)?.kind, expectedKind);
    submitClaim(state, ME, state.claimWindow.id, 'claim');
    runBots(state);
}

test('the demo wall uses the full 144-tile inventory', () => {
    const wall = buildDemoWall();
    assert.equal(wall.length, 144);
    assert.equal(faceCount(wall, '1WAN'), 4);
    assert.equal(faceCount(wall, 'FLO_1'), 1);
});

test('the demo deal starts the presenter on discard with the opening tile, Gold and specials', () => {
    const state = createDemoRound({ clock: NO_TIMERS });
    const me = state.players[ME];
    assert.equal(state.phase, 'discard');
    assert.equal(state.currentSeat, ME);
    assert.equal(me.concealed.length, 17);
    assert.equal(me.concealed.find((tile) => tile.id === state.openingTileId).tileId, '1BIN');
    assert.equal(state.gold.tileId, '8WAN');
    assert.ok(me.concealed.some((tile) => tile.tileId === '8WAN'), 'presenter holds a Gold wildcard');
    assert.deepEqual(me.specials.map((tile) => tile.tileId).sort(), ['FLO_1', 'SZN_SPR']);
    for (const bot of [1, 2, 3]) assert.equal(state.players[bot].specials.length, 0);
});

test('following the presenter script shows a Peng, a Chi and a special, then a self-drawn win', () => {
    const state = createDemoRound({ clock: NO_TIMERS });
    discardFace(state, '1BIN');
    runBots(state);
    claim(state, 'peng');
    assert.equal(state.players[ME].melds[0].kind, 'peng');

    discardFace(state, '7TAO');
    runBots(state);
    claim(state, 'chi');
    assert.equal(state.players[ME].melds[1].kind, 'chi');

    discardFace(state, '9BIN');
    runBots(state);
    assert.equal(state.phase, 'drawFront');
    assert.equal(state.currentSeat, ME);
    drawFront(state, ME);
    assert.equal(state.phase, 'drawBack', 'the front draw is a special');
    assert.equal(state.players[ME].specials.at(-1).tileId, 'FLO_2');
    drawBack(state, ME);
    assert.equal(state.phase, 'over');
    assert.equal(state.winner, ME);
    assert.equal(state.endReason, 'self_draw');
    assert.ok(state.score.total > 0);
});

test('a missed Chi can still be taken as a retained Chi on the presenter\'s turn', () => {
    const state = createDemoRound({ clock: NO_TIMERS });
    discardFace(state, '1BIN');
    runBots(state);
    claim(state, 'peng');
    discardFace(state, '7TAO');
    runBots(state);
    // The presenter lets the window close instead of claiming.
    submitClaim(state, ME, state.claimWindow.id, 'pass');
    runBots(state);
    assert.equal(state.retainedChi?.seat, ME);
    claimRetainedChi(state, ME, state.retainedChi.windowId);
    assert.equal(state.players[ME].melds[1].kind, 'chi');
});

test('a demo room fills with ready bots, starts the scripted round when the presenter readies, and closes when they leave', async () => {
    const { createRoomManager } = await import('../src/rooms/manager.js');
    const { SERVER_MESSAGES } = await import('../../shared/protocol.js');
    const timers = [];
    const rooms = createRoomManager({
        now: NO_TIMERS.now,
        setTimer(callback) { timers.push(callback); return timers.length; },
        clearTimer() {},
        createDemo: (options) => createDemoRound({ ...options, clock: NO_TIMERS }),
    });
    const sent = [];
    const presenter = { send: (data) => sent.push(JSON.parse(data)) };
    const watcher = { send() {} };
    rooms.addConnection(presenter);
    rooms.addConnection(watcher);
    rooms.createDemoRoom(presenter, 'Sunny');
    const last = (type) => sent.findLast((message) => message.type === type)?.payload;

    const roomCode = last(SERVER_MESSAGES.ROOM_STATE).roomId;
    assert.throws(() => rooms.joinRoom(watcher, roomCode, 'W'), /private demo room/);
    let listed = null;
    rooms.listRooms({ send: (data) => { listed = JSON.parse(data).payload.rooms; } });
    assert.deepEqual(listed, [], 'the demo room stays out of the room list');

    // Bots join one per timer tick, already ready; the round waits for the presenter.
    while (timers.length > 0) timers.shift()();
    let roomState = last(SERVER_MESSAGES.ROOM_STATE);
    assert.deepEqual(roomState.seats.map((seat) => seat.name), ['Sunny', 'Mei', 'Jun', 'Lin']);
    assert.deepEqual(roomState.seats.map((seat) => seat.ready), [false, true, true, true]);
    assert.equal(roomState.roundId, null);

    rooms.setReady(presenter, true);
    roomState = last(SERVER_MESSAGES.ROOM_STATE);
    assert.ok(roomState.roundId);
    const opening = last(SERVER_MESSAGES.SNAPSHOT);
    assert.equal(opening.you, 0);
    assert.equal(opening.legalActions.discard, true);
    assert.equal(opening.demoHintTileId, opening.openingTileId, 'the presenter is shown the scripted discard');

    const tile = opening.ownHand.find((entry) => entry.id === opening.openingTileId);
    rooms.playerAction(presenter, { requestId: 'r1', roundId: roomState.roundId, kind: 'discard', tileId: tile.id });
    // Bots pass the discard, then seat 1 draws, discards 6BIN and the presenter is offered the Peng.
    for (let step = 0; step < 10 && !last(SERVER_MESSAGES.SNAPSHOT).legalActions.claim; step++) timers.shift()();
    assert.equal(last(SERVER_MESSAGES.SNAPSHOT).legalActions.claim, 'peng');

    rooms.leaveRoom(presenter);
    assert.throws(() => rooms.joinRoom(watcher, roomState.roomId, 'W'), /no such room/);
});
