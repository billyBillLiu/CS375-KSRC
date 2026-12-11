import { RECONNECT_HOLD_MS } from '../../../shared/protocol.js';

function mapTile(tile) {
    return tile && { id: tile.id, identity: tile.tileId };
}

function handOrder(tile) {
    const suit = ['WAN', 'TAO', 'BIN'].indexOf(tile.identity.slice(1));
    return suit * 9 + Number(tile.identity[0]);
}

// A pending tile is still public to everyone, but only claimants need it in the center.
export function getDiscardDisplay(view) {
    const pending = view.pendingDiscard;
    const centerDiscard = pending && view.legalActions?.claim ? pending : null;
    const piles = view.players.map(player => {
        const tiles = [...(player.discards ?? [])];
        if (pending && !centerDiscard && pending.seat === player.seat) {
            tiles.push(pending.tile);
        }
        return { seat: player.seat, tiles };
    });
    return { centerDiscard, piles };
}

// Adapt the private server snapshot to the Canvas view without changing seats.
export function createTableView(snapshot) {
    return {
        roundId: snapshot.roundId,
        viewerSeat: snapshot.you,
        currentSeat: snapshot.currentSeat,
        phase: snapshot.phase,
        winner: snapshot.winner ?? null,
        wallCount: snapshot.wallCount,
        ownHand: snapshot.ownHand.map(mapTile).sort((a, b) => handOrder(a) - handOrder(b)),
        goldIndicator: mapTile(snapshot.gold),
        pendingDiscard: snapshot.pendingDiscard && {
            seat: snapshot.pendingDiscard.fromSeat,
            tile: mapTile(snapshot.pendingDiscard.tile),
        },
        claimWindowId: snapshot.claimWindowId,
        retainedChi: snapshot.retainedChi,
        legalActions: snapshot.legalActions,
        openingTileId: snapshot.openingTileId ?? null,
        demoHintTileId: snapshot.demoHintTileId ?? null,
        players: snapshot.players.map(player => ({
            seat: player.seat,
            concealedCount: player.concealedCount,
            melds: player.melds.map(meld => ({
                id: meld.id,
                type: meld.kind,
                fromSeat: meld.fromSeat,
                // The engine stores the claimed tile first; show the meld in rank order.
                tiles: meld.tiles.map(mapTile).sort((a, b) => handOrder(a) - handOrder(b)),
            })),
            specials: player.specials.map(mapTile),
            discards: player.discards.map(mapTile),
        })),
    };
}

// The tile drawn this turn is the one new tile in the local hand since the
// previous snapshot. It stays marked until it is discarded or the turn ends.
// The dealer's extra opening tile comes from the server, since there is no earlier hand to compare.
export function findDrawnTileId(previous, next) {
    // The winner's last tile stays marked too, so the pause before the end screen shows it.
    const isOwnDiscardTurn = next.currentSeat === next.viewerSeat && next.phase === 'discard';
    const isOwnWin = next.phase === 'over' && next.winner === next.viewerSeat;
    if (!isOwnDiscardTurn && !isOwnWin) return null;
    if (next.openingTileId && next.ownHand.some((tile) => tile.id === next.openingTileId)) return next.openingTileId;
    if (!previous || previous.roundId !== next.roundId) return null;
    const previousIds = new Set(previous.ownHand.map((tile) => tile.id));
    const added = next.ownHand.filter((tile) => !previousIds.has(tile.id));
    if (added.length === 1) return added[0].id;
    return added.length === 0 && next.ownHand.some((tile) => tile.id === previous.drawnTileId)
        ? previous.drawnTileId : null;
}

// Specials drawn this turn: new local specials since the previous snapshot,
// kept until the turn ends. A chain of specials marks every one of them.
export function findDrawnSpecialIds(previous, next) {
    if (!previous || previous.roundId !== next.roundId) return [];
    if (next.currentSeat !== next.viewerSeat || !['drawBack', 'discard'].includes(next.phase)) return [];
    const previousIds = new Set(previous.players[next.viewerSeat].specials.map((tile) => tile.id));
    const added = next.players[next.viewerSeat].specials.filter((tile) => !previousIds.has(tile.id));
    return [...(previous.drawnSpecialIds ?? []), ...added.map((tile) => tile.id)];
}

// The reconnect countdown shown during a paused round, or null when no seat is held.
// Times: serverNow is the server's clock; clientNow and connectionLostAt are this browser's.
export function createReconnectNotice({ viewerSeat, isConnected, waitingFor, serverNow, clientNow, connectionLostAt }) {
    if (!isConnected) {
        // Our own deadline is unknown while offline, so count from when the socket closed.
        const remaining = connectionLostAt + RECONNECT_HOLD_MS - clientNow;
        const footer = remaining > 0 ? 'Your seat is held until the timer runs out.'
            : 'The round may have ended. Still trying to reconnect…';
        return reconnectNotice('Connection Lost', 'Reconnecting to the table…', footer, remaining, viewerSeat);
    }
    if (waitingFor.length === 0) return null;
    const first = waitingFor.reduce((soonest, seat) => (seat.reconnectDeadline < soonest.reconnectDeadline ? seat : soonest));
    const names = waitingFor.map((seat) => seat.name).join(', ');
    if (waitingFor.some((seat) => seat.inactive)) {
        const ownHold = waitingFor.some((seat) => seat.inactive && seat.seat === viewerSeat);
        return reconnectNotice(ownHold ? 'Are you still playing?' : 'Round paused',
            ownHold ? 'Select "I\'m back" below the table to resume.' : `Waiting for ${names} to return…`,
            'The round ends if the timer runs out.', first.reconnectDeadline - serverNow, first.seat);
    }
    return reconnectNotice(waitingFor.length === 1 ? 'Player Disconnected' : 'Players Disconnected',
        `Waiting for ${names} to reconnect…`, 'Everyone returns to the room if the timer runs out.',
        first.reconnectDeadline - serverNow, first.seat);
}

function reconnectNotice(title, message, footer, remainingMs, seat) {
    const remaining = Math.max(0, remainingMs);
    return {
        title, message, footer,
        seconds: Math.ceil(remaining / 1000),
        fraction: remaining / RECONNECT_HOLD_MS,
        seatNumber: seat + 1,
    };
}

// What the end screen shows once a round is over. seatNames come from the room state,
// since snapshots identify players only by seat.
export function createRoundResult(snapshot, seatNames = []) {
    const base = { roundId: snapshot.roundId, endReason: snapshot.endReason };
    if (snapshot.winner === null || !snapshot.score) return { ...base, kind: 'noWinner' };
    const winner = snapshot.players[snapshot.winner];
    const byRank = (a, b) => handOrder(a) - handOrder(b);
    return {
        ...base,
        kind: 'win',
        winnerName: seatNames[snapshot.winner] ?? `Seat ${snapshot.winner + 1}`,
        isViewer: snapshot.winner === snapshot.you,
        selfDraw: snapshot.endReason === 'self_draw',
        // Concealed groups keep the server's tile order, so a Gold tile stays in the slot it fills.
        groups: (snapshot.revealedWinnerGroups ?? [{ kind: 'hand', tiles: snapshot.revealedWinnerHand ?? [] }])
            .map((group) => ({ kind: group.kind, tiles: group.tiles.map(mapTile) })),
        melds: winner.melds.map((meld) => ({ kind: meld.kind, tiles: meld.tiles.map(mapTile).sort(byRank) })),
        specials: winner.specials.map(mapTile),
        goldIdentity: snapshot.gold?.tileId ?? null,
        score: snapshot.score,
    };
}

export const RANK_SPIN_MS = 2600;

// The slot-reel rank: it starts several places below the player's spot and rolls
// up to it, overshooting slightly before settling like a reel clicking into place.
export function rankReelStart(rank, entries) {
    return rank + Math.max(6, entries - rank + 1);
}

export function rankReelValue(start, rank, elapsedMs) {
    const t = Math.min(1, Math.max(0, elapsedMs / RANK_SPIN_MS));
    const overshoot = 1.2;
    const eased = 1 + (overshoot + 1) * (t - 1) ** 3 + overshoot * (t - 1) ** 2;
    return Math.max(1, start + (rank - start) * eased);
}
