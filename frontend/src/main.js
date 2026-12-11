import './styles.css';
import { CLIENT_MESSAGES, SERVER_MESSAGES } from '../../shared/protocol.js';
import { initializeRenderer } from './canvas/renderer.js';
import { connectToServer } from './network/client.js';
import { createLobby } from './ui/lobby.js';
import { createLeaderboard } from './ui/leaderboard.js';
import { createGameControls } from './ui/game-controls.js';
import { findHandTileAt, toLogicalPoint } from './canvas/input.js';
import { RESULTS_REVEAL_DELAY_MS, isResultsAnimating, resultsToggleAt } from './canvas/results.js';
import {
    createReconnectNotice, createRoundResult, createTableView, findDrawnSpecialIds, findDrawnTileId,
} from './game/view.js';
import { renderRoundDetails } from './ui/round-details.js';

const canvas = document.querySelector('#game');
const resumeTurn = document.querySelector('#resume-turn');
const status = document.querySelector('.status');
const connectionStatus = document.querySelector('.connection-status');
const roundSummary = document.querySelector('.round-summary');
const seatSummary = document.querySelector('.seat-summary');
const roundDetails = document.querySelector('.round-details');
const params = new URLSearchParams(window.location.search);
// Dev-only previews draw fixtures, so live server messages must not replace them.
const samplePreview = import.meta.env.DEV && (params.has('sample') || params.has('results'));
let renderer = null;
let tableView = null;
let roomSeatNames = [];
// The end screen state: createRoundResult() plus visibility and leaderboard animation fields.
let results = null;
let resultsFrame = null;
const leaderboard = createLeaderboard(document.querySelector('.leaderboard'), document.querySelector('.round-result'), {
    onStandings(roundId, status, standings) {
        if (results?.roundId !== roundId) return;
        results.standingsStatus = status;
        if (standings && !results.standings) {
            results.standings = standings;
            // A reel that arrives during the reveal pause starts spinning once the screen shows.
            results.standingsShownAt = results.revealing ? null : performance.now();
        }
        drawResults();
    },
});

// The end screen once the reveal pause is over; null while the finished table is shown.
function shownResults() {
    return results && !results.revealing ? results : null;
}

// Redraws the end screen, and keeps redrawing each frame while the rank reel spins.
function drawResults() {
    renderer?.setResults(shownResults());
    if (resultsFrame === null && shownResults() && isResultsAnimating(results, performance.now())) {
        resultsFrame = requestAnimationFrame(() => {
            resultsFrame = null;
            drawResults();
        });
    }
}

function showResultsForSnapshot(snapshot) {
    if (snapshot.phase !== 'over') {
        results = null;
    } else if (results?.roundId !== snapshot.roundId) {
        results = {
            ...createRoundResult(snapshot, roomSeatNames), revealing: true,
            visible: true, hovered: false, standings: null, standingsStatus: 'saving', standingsShownAt: null,
        };
        canvas.setAttribute('aria-label', results.kind === 'win'
            ? `Round over. ${results.winnerName} won with ${results.score.total} points. Press Escape to view the table.`
            : 'Round over. The wall was exhausted with no winner.');
        const revealedRound = results;
        setTimeout(() => revealResults(revealedRound), RESULTS_REVEAL_DELAY_MS);
    }
    drawResults();
}

// Ends the pause that keeps the finished table, and its winning tile, on screen.
function revealResults(revealedRound) {
    if (results !== revealedRound) return;
    results.revealing = false;
    if (results.standings) results.standingsShownAt = performance.now();
    drawResults();
}

// Showing the results again replays the rank reel.
function toggleResults() {
    results.visible = !results.visible;
    if (results.visible && results.standings) results.standingsShownAt = performance.now();
    drawResults();
}

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && shownResults() && !lobby.isVisible()) toggleResults();
});

const controls = createGameControls(document.querySelector('.game-controls'), {
    send: (type, payload) => connection.send(type, payload),
    onSelectionChange: (selectedTileId) => drawTable(selectedTileId),
});

function drawTable(selectedTileId) {
    renderer?.setView(tableView && { ...tableView, selectedTileId });
}

canvas.addEventListener('click', (event) => {
    const { x, y } = toLogicalPoint(canvas, event);
    if (lobby.click(x, y) || !tableView) return;
    if (shownResults()) {
        if (resultsToggleAt(results, x, y)) toggleResults();
        if (results.visible) return;
    }
    const tileId = findHandTileAt(tableView, x, y);
    if (tileId !== null) controls.select(tileId);
});

canvas.addEventListener('mousemove', (event) => {
    const { x, y } = toLogicalPoint(canvas, event);
    const overResultsButton = Boolean(shownResults() && !lobby.isVisible() && resultsToggleAt(results, x, y));
    if (results && results.hovered !== overResultsButton) {
        results.hovered = overResultsButton;
        drawResults();
    }
    canvas.style.cursor = lobby.hover(x, y) || overResultsButton ? 'pointer' : '';
});

function showSnapshot(snapshot) {
    leaderboard.showResult(snapshot);
    showResultsForSnapshot(snapshot);
    const nextView = createTableView(snapshot);
    nextView.drawnTileId = findDrawnTileId(tableView, nextView);
    nextView.drawnSpecialIds = findDrawnSpecialIds(tableView, nextView);
    tableView = nextView;
    waitingFor = snapshot.waitingFor ?? [];
    serverClockOffsetMs = Date.now() - snapshot.serverNow;
    drawTable(controls.setView(tableView));
    updateReconnectNotice();
    const youLabel = tableView.currentSeat === tableView.viewerSeat ? ' (you)' : '';
    const turnText = tableView.phase === 'over'
        ? 'Round ended' : `Turn: seat ${tableView.currentSeat}${youLabel}`;
    roundSummary.textContent = `Wall: ${tableView.wallCount} tiles · ${turnText}`;
    seatSummary.textContent = ['Bottom', 'Right', 'Top', 'Left'].map((side, offset) => {
        const seat = (tableView.viewerSeat + offset) % 4;
        return `${side}: seat ${seat}${offset === 0 ? ' (you)' : ''}`;
    }).join(' · ');
    renderRoundDetails(roundDetails, tableView);
}

function clearRound() {
    leaderboard.clear();
    results = null;
    drawResults();
    canvas.setAttribute('aria-label', 'Mahjong table');
    tableView = null;
    waitingFor = [];
    updateReconnectNotice();
    controls.clear();
    renderer?.setView(null);
    roundSummary.textContent = '';
    seatSummary.textContent = '';
    roundDetails.replaceChildren();
}

const lobby = createLobby({
    canvas,
    nameInput: document.querySelector('#player-name'),
    codeInput: document.querySelector('#room-code'),
    send: (type, payload) => connection.send(type, payload),
    onChange: (menu) => renderer?.setMenu(menu),
    demo: params.has('demo'),
});
if (samplePreview || params.has('atlas')) lobby.hide();

// Each room has its own ?room= URL, so an invite link opens straight into that room.
function roomInUrl() {
    return new URLSearchParams(window.location.search).get('room');
}

function setRoomInUrl(roomId) {
    const url = new URL(window.location.href);
    if (roomId === null) url.searchParams.delete('room');
    else url.searchParams.set('room', roomId);
    window.history.replaceState(null, '', url);
}

// Seat tokens live in sessionStorage, so a reload or dropped connection in this
// tab can reclaim the seat while the server holds it, without sharing it with other tabs.
function seatTokenKey(roomId) {
    return `mahjong-seat-${roomId}`;
}

let isConnected = false;
let pendingRoom = null; // { roomId, resuming } while a join or resume request is in flight
let waitingFor = [];
let serverClockOffsetMs = 0;
let connectionLostAt = null; // set on the first close, kept through retries

function enterRoomFromUrl() {
    const roomId = roomInUrl();
    if (!roomId) {
        connection.send(CLIENT_MESSAGES.LIST_ROOMS);
        return;
    }
    const token = sessionStorage.getItem(seatTokenKey(roomId));
    pendingRoom = { roomId, resuming: token !== null };
    if (token) connection.send(CLIENT_MESSAGES.RESUME_SEAT, { roomId, token });
    else lobby.joinRoom(roomId);
}

// Shown over the table during a live round: our own lost connection, or a held seat's countdown.
function updateReconnectNotice() {
    const roundIsLive = tableView && tableView.phase !== 'over';
    resumeTurn.hidden = !roundIsLive || !isConnected
        || !waitingFor.some((seat) => seat.inactive && seat.seat === tableView.viewerSeat);
    renderer?.setReconnectNotice(roundIsLive ? createReconnectNotice({
        viewerSeat: tableView.viewerSeat,
        isConnected,
        waitingFor,
        serverNow: Date.now() - serverClockOffsetMs,
        clientNow: Date.now(),
        connectionLostAt,
    }) : null);
}
resumeTurn.addEventListener('click', () => {
    const roomId = roomInUrl();
    connection.send(CLIENT_MESSAGES.RESUME_SEAT, { roomId, token: sessionStorage.getItem(seatTokenKey(roomId)) });
    resumeTurn.hidden = true;
});
// ponytail: a fixed 250 ms tick; it only redraws while a notice is showing.
setInterval(updateReconnectNotice, 250);

const connection = connectToServer({
    onStatus(state) {
        isConnected = state === 'open';
        lobby.setConnected(isConnected);
        if (state === 'connecting') connectionStatus.textContent = 'Connecting to server…';
        if (state === 'open') {
            connectionStatus.textContent = 'Connected';
            connectionLostAt = null;
            enterRoomFromUrl();
        }
        if (state === 'closed') {
            connectionStatus.textContent = 'Connection lost. Reconnecting…';
            connectionLostAt ??= Date.now();
            controls.cancelPending();
        }
        updateReconnectNotice();
    },
    onMessage({ type, payload }) {
        if (samplePreview) return;
        if (type === SERVER_MESSAGES.ROOM_LIST) {
            // Other rooms' changes can arrive while a join or resume is pending.
            if (!pendingRoom && roomInUrl()) {
                sessionStorage.removeItem(seatTokenKey(roomInUrl()));
                setRoomInUrl(null);
            }
            lobby.showRoomList(payload.rooms);
            if (payload.notice) lobby.showMessage(payload.notice);
            clearRound();
        } else if (type === SERVER_MESSAGES.ROOM_STATE) {
            pendingRoom = null;
            roomSeatNames = payload.seats.map((seat) => seat?.name ?? null);
            sessionStorage.setItem(seatTokenKey(payload.roomId), payload.token);
            setRoomInUrl(payload.roomId);
            lobby.showRoomState(payload, window.location.href);
            if (payload.notice) lobby.showMessage(payload.notice);
            if (!payload.roundId) clearRound();
        } else if (type === SERVER_MESSAGES.SNAPSHOT) {
            showSnapshot(payload);
        } else if (type === SERVER_MESSAGES.ACTION_RESULT) {
            controls.handleResult(payload);
        } else if (type === SERVER_MESSAGES.ERROR) {
            connectionStatus.textContent = `Server error: ${payload.reason}`;
            if (pendingRoom?.resuming) {
                // The seat is gone (the hold expired or the room reset); try an ordinary join.
                sessionStorage.removeItem(seatTokenKey(pendingRoom.roomId));
                pendingRoom.resuming = false;
                lobby.joinRoom(pendingRoom.roomId);
            } else if (pendingRoom) {
                lobby.showMessage(`Could not join room ${pendingRoom.roomId}: ${payload.reason}`);
                pendingRoom = null;
                connection.send(CLIENT_MESSAGES.LIST_ROOMS);
            } else {
                lobby.showMessage(payload.reason);
            }
        }
    },
});

try {
    renderer = await initializeRenderer(canvas);
    // A snapshot can arrive while the artwork is still loading.
    renderer.setView(tableView);
    renderer.setMenu(lobby.menuState());
    drawResults();
    if (import.meta.env.DEV) {
        if (params.has('results')) showResultsPreview((await import('./dev/fixtures.js')).makeFinishedSnapshot());
        if (params.has('sample') || params.has('atlas')) {
            const fixtures = await import('./dev/fixtures.js');
            if (params.has('sample')) fixtures.showSamplePreview(canvas.parentElement, renderer);
            if (params.has('atlas')) await fixtures.showAtlasPreview(canvas.parentElement);
        }
    }
} catch (error) {
    status.textContent = 'Unable to load the Mahjong table. Please reload to try again.';
    console.error(error);
}

// ?results (development only): the end screen with a sample win and a Replay button.
function showResultsPreview(snapshot) {
    roomSeatNames = ['Ana', 'Bo', 'Cy', 'Di'];
    showResultsForSnapshot(snapshot);
    const standings = {
        daily: { rank: 3, entries: 14, bestScore: 40, isPersonalBest: true },
        weekly: { rank: 9, entries: 41, bestScore: 40, isPersonalBest: true },
    };
    const replay = document.createElement('button');
    replay.type = 'button';
    replay.textContent = 'Replay rank animation';
    replay.addEventListener('click', () => {
        results.visible = true;
        results.standings = null;
        results.standingsStatus = 'saving';
        drawResults();
        setTimeout(() => leaderboardPreviewSaved(standings), 600);
    });
    canvas.after(replay);
    setTimeout(() => leaderboardPreviewSaved(standings), 600);
}

function leaderboardPreviewSaved(standings) {
    results.standingsStatus = 'saved';
    results.standings = standings;
    results.standingsShownAt = performance.now();
    drawResults();
}
