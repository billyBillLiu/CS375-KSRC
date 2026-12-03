import { createRound, discard, drawBack, drawFront, resolveClaimsIfAllResponded, submitClaim } from './engine.js';
import { getBestClaim } from './rules.js';
import { TILE_IDS, isSpecial } from './tiles.js';

// A scripted round for short presentations. Player 1 (seat 0, the dealer) is one
// turn from winning and meets every feature on the way: the opening tile, a Gold
// wildcard, collected specials, a Peng, a Chi, a special drawn and replaced from
// the back, then a self-drawn win. The other seats are bots that pass every claim
// and discard what they draw, so the wall below decides the whole round.
//
// Presenter script: discard 1BIN (highlighted) → Claim the Peng on 6BIN → discard
// 7TAO → Claim the Chi on 3TAO → discard 9BIN → Draw front (a flower) → Draw back
// (9TAO) wins with 1WAN · Gold 8WAN · 3WAN as a run.
export const DEMO_PRESENTER_SEAT = 0;
export const DEMO_BOT_NAMES = ['Mei', 'Jun', 'Lin'];
// Long enough for a presenter who is talking; bot-only windows close at once.
export const DEMO_CLAIM_WINDOW_MS = 20000;

const GOLD = '8WAN';
// Seat 0's 16 dealt tiles. FLO_1 and SZN_SPR are replaced from the back of the wall
// by 7TAO and 9TAO during setup, and the dealer's extra 17th tile is 1BIN.
const PRESENTER_DEAL = '6BIN 6BIN 2TAO 4TAO 1WAN 8WAN 3WAN 7BIN 8BIN 9BIN 5WAN 5WAN 5WAN 9BIN FLO_1 SZN_SPR';
const OPENING_TILE = '1BIN';
const SETUP_REPLACEMENTS = ['7TAO', '9TAO']; // popped from the back in this order
// Front of the wall after the deal, in draw order: bots' draws (and discards), then seat 0's.
const FRONT_DRAWS = [
    '6BIN', // seat 1 discards it: Peng
    '6WAN', '7WAN', // seats 1 and 2
    '3TAO', // seat 3 discards it: Chi (seat 0 is next)
    '6WAN', '7WAN', '9WAN', // seats 1, 2 and 3; none of these lets seat 0 claim or win
    'FLO_2', // seat 0's front draw: a special, so the next draw comes from the back
];
const WINNING_BACK_DRAW = '9TAO';
// The presenter's scripted discards, one before each claim and one after the last.
const SCRIPTED_DISCARDS = ['1BIN', '7TAO', '9BIN'];

export function createDemoRound(options = {}) {
    return createRound({ ...options, wall: buildDemoWall(), claimWindowMs: options.claimWindowMs ?? DEMO_CLAIM_WINDOW_MS });
}

// Faces in front-to-back order, using the full 144-tile inventory.
export function buildDemoWall() {
    const remaining = [];
    for (const tileId of TILE_IDS) {
        const copies = tileId.startsWith('FLO_') || tileId.startsWith('SZN_') ? 1 : 4;
        for (let copy = 0; copy < copies; copy++) remaining.push(tileId);
    }
    function take(face) {
        const index = remaining.indexOf(face);
        if (index === -1) throw new Error(`Demo wall needs one more ${face}`);
        remaining.splice(index, 1);
        return face;
    }
    const presenter = PRESENTER_DEAL.split(' ').map(take);
    const scripted = [OPENING_TILE, ...SETUP_REPLACEMENTS, ...FRONT_DRAWS, WINNING_BACK_DRAW, GOLD].map(take);
    // Bots hold plain, scattered tiles: no specials and no Gold, so they never
    // replace, use a wildcard or self-draw a win from their scripted draws.
    const plain = remaining.filter((face) => !isSpecial(face) && face !== GOLD);
    const bots = [0, 1, 2].map((bot) => plain.filter((_, index) => index % 5 === bot).slice(0, 16));
    for (const face of bots.flat()) take(face);

    const deal = [];
    const hands = [presenter, ...bots];
    for (let packet = 0; packet < 4; packet++) {
        for (const hand of hands) deal.push(...hand.slice(packet * 4, packet * 4 + 4));
    }
    const [opening, firstReplacement, secondReplacement] = scripted;
    const back = [WINNING_BACK_DRAW, GOLD, secondReplacement, firstReplacement];
    return [...deal, opening, ...FRONT_DRAWS, ...remaining, ...back];
}

// The presenter's next scripted discard (a tile ID from their own hand), or null when
// it is not their discard. Each scripted claim adds a meld, so the meld count says
// how far through the script they are.
export function findDemoDiscardHint(state, presenterSeat = DEMO_PRESENTER_SEAT) {
    if (state.phase !== 'discard' || state.currentSeat !== presenterSeat) return null;
    const player = state.players[presenterSeat];
    const face = SCRIPTED_DISCARDS[player.melds.length];
    return player.concealed.find((tile) => tile.tileId === face)?.id ?? null;
}

// Each bot discards the tile it just drew; remembered per round and seat.
const drawnByRound = new WeakMap();

// Takes one bot action, or passes for everyone who cannot claim. Returns true if
// anything changed. The presenter is never acted for when they have a claim.
export function playDemoBots(state, presenterSeat = DEMO_PRESENTER_SEAT) {
    if (state.phase === 'over') return false;
    if (state.phase === 'claims') {
        const window = state.claimWindow;
        let changed = false;
        window.choices.forEach((choice, seat) => {
            if (choice !== null || seat === state.pendingDiscard.fromSeat) return;
            if (seat === presenterSeat && getBestClaim(state, seat) !== null) return;
            submitClaim(state, seat, window.id, 'pass');
            changed = true;
        });
        return resolveClaimsIfAllResponded(state) || changed;
    }
    const seat = state.currentSeat;
    if (seat === presenterSeat) return false;
    const hand = state.players[seat].concealed;
    if (state.phase === 'drawFront' || state.phase === 'drawBack') {
        const before = new Set(hand.map((tile) => tile.id));
        (state.phase === 'drawFront' ? drawFront : drawBack)(state, seat);
        const drawn = hand.find((tile) => !before.has(tile.id));
        if (!drawnByRound.has(state)) drawnByRound.set(state, new Map());
        if (drawn) drawnByRound.get(state).set(seat, drawn.id);
        return true;
    }
    if (state.phase === 'discard') {
        const drawnId = drawnByRound.get(state)?.get(seat);
        discard(state, seat, hand.some((tile) => tile.id === drawnId) ? drawnId : hand.at(-1).id);
        return true;
    }
    return false;
}
