import { drawSprite, tiles } from './atlas.js';
import { TABLE_HEIGHT, TABLE_WIDTH } from './layout.js';
import { COLORS, drawButton, drawFrame, drawText, text } from './menu.js';
import { RANK_SPIN_MS, rankReelStart, rankReelValue } from '../game/view.js';

// The end-of-round screen: winner, revealed hand, score and an animated leaderboard
// rank. Drawing and hit testing share these rectangles.
const PANEL = { x: 40, y: 20, w: 304, h: 178 };
// How long the finished table stays visible, so players see the winning tile first.
export const RESULTS_REVEAL_DELAY_MS = 2000;
const REEL = { x: 236, y: 127, w: 60, h: 26 };
const HAND_ROW = { centerX: 192, y: 76, maxWidth: 284 };
export const RESULTS_TOGGLE = {
    shown: { id: 'hideResults', label: 'View Table', x: 152, y: 180, w: 80, h: 14, small: true },
    hidden: { id: 'showResults', label: 'Results', x: 318, y: 4, w: 60, h: 14, small: true },
};

export function resultsToggleAt(results, x, y) {
    const button = results.visible ? RESULTS_TOGGLE.shown : RESULTS_TOGGLE.hidden;
    const inside = x >= button.x && x <= button.x + button.w && y >= button.y && y <= button.y + button.h;
    return inside ? button : null;
}

// True while the rank reel or its landing glow still needs new frames.
export function isResultsAnimating(results, now) {
    return results.visible && results.standingsShownAt !== null
        && now - results.standingsShownAt < RANK_SPIN_MS + LANDING_GLOW_MS;
}
const LANDING_GLOW_MS = 700;

// results: createRoundResult() plus { visible, hovered, standings, standingsStatus, standingsShownAt }
export function drawResults(context, atlas, results, now) {
    context.save();
    if (!results.visible) {
        drawButton(context, RESULTS_TOGGLE.hidden, results.hovered);
        context.restore();
        return;
    }
    context.fillStyle = COLORS.wash;
    context.fillRect(0, 0, TABLE_WIDTH, TABLE_HEIGHT);
    drawFrame(context, PANEL.x, PANEL.y, PANEL.w, PANEL.h, COLORS.panel, COLORS.gold);
    if (results.kind === 'win') drawWin(context, atlas, results, now);
    else drawNoWinner(context);
    drawButton(context, RESULTS_TOGGLE.shown, results.hovered);
    context.restore();
}

function drawNoWinner(context) {
    drawText(context, text('Wall Exhausted', 192, 86, { size: 16, bold: true, color: COLORS.goldText, shadow: true }));
    drawText(context, text('Nobody won this round, so no score is awarded.', 192, 106, { size: 7, color: COLORS.muted }));
}

function drawWin(context, atlas, results, now) {
    const title = results.isViewer ? 'You Win!' : `${results.winnerName} Wins!`;
    drawText(context, text(title, 192, 38, { size: 15, bold: true, color: COLORS.goldText, shadow: true, maxWidth: 280 }));
    drawText(context, text(results.selfDraw ? 'Self drawn win' : 'Won on a discard', 192, 51,
        { size: 6, color: COLORS.muted }));
    drawWinningHand(context, atlas, results);
    drawSpecials(context, atlas, results.specials);

    context.fillStyle = COLORS.panelEdge;
    context.fillRect(52, 111, 280, 1);
    context.fillRect(192, 116, 1, 56);
    drawScore(context, results.score);
    drawStanding(context, results, now);
}

const GROUP_LABELS = { pair: 'Pair', run: 'Run', triplet: 'Triplet', chi: 'Chi', peng: 'Peng', kong: 'Kong', hand: '' };
const GROUP_GAP = 9;
const MELD_SECTION_GAP = 18;

// Each concealed combination, then each claimed meld, spaced apart with a label
// underneath so the hand reads as its groups. Concealed Gold tiles keep their Gold art.
function drawWinningHand(context, atlas, { groups, melds, goldIdentity }) {
    const items = [
        ...groups.map((group) => ({ ...group, claimed: false })),
        ...melds.map((meld) => ({ ...meld, claimed: true })),
    ].filter((group) => group.tiles.length > 0);
    const gapBefore = (index) => (index === 0 ? 0 : items[index].claimed && !items[index - 1].claimed
        ? MELD_SECTION_GAP : GROUP_GAP);
    const naturalWidth = items.reduce((sum, group, index) => sum + gapBefore(index) + group.tiles.length * 20, 0);
    const scale = Math.min(0.7, HAND_ROW.maxWidth / naturalWidth);
    const labelY = HAND_ROW.y + 31 * scale / 2 + 5;
    let x = HAND_ROW.centerX - naturalWidth * scale / 2;
    items.forEach((group, index) => {
        x += gapBefore(index) * scale;
        const groupStart = x;
        for (const tile of group.tiles) {
            const isGold = !group.claimed && tile.identity === goldIdentity;
            const sprite = isGold ? tiles[tile.identity].goldHand : tiles[tile.identity].revealed.south;
            drawScaledSprite(context, atlas, sprite, x + 10 * scale, HAND_ROW.y, scale);
            x += 20 * scale;
        }
        drawText(context, text(GROUP_LABELS[group.kind] ?? '', (groupStart + x) / 2, labelY,
            { size: 4.5, bold: group.claimed, color: group.claimed ? COLORS.goldText : COLORS.muted }));
    });
}

function drawSpecials(context, atlas, specials) {
    if (specials.length === 0) return;
    const scale = 0.3;
    const step = 7;
    const startX = 192 - (specials.length - 1) * step / 2;
    specials.forEach((tile, index) => {
        drawScaledSprite(context, atlas, tiles[tile.identity].revealed.south, startX + index * step, 103, scale);
    });
}

function drawScore(context, score) {
    drawText(context, text('SCORE', 118, 121, { size: 5.5, bold: true, color: COLORS.muted }));
    drawText(context, text(formatPoints(score.total), 118, 139, { size: 22, bold: true, color: COLORS.goldText, shadow: true }));
    const melds = [
        `${score.runs} run${score.runs === 1 ? '' : 's'} ×1`,
        `${score.triplets} triplet${score.triplets === 1 ? '' : 's'} ×2`,
        `${score.kongs} Kong${score.kongs === 1 ? '' : 's'} ×4`,
    ].join(' · ');
    drawText(context, text(`${melds} = ${formatPoints(score.basePoints)}`, 118, 157, { size: 5, color: COLORS.cream, maxWidth: 136 }));
    const bonus = `${score.specials} special${score.specials === 1 ? '' : 's'} ×${score.specialMultiplier}`
        + ` · ${score.winMultiplier === 2 ? 'self draw ×2' : 'discard ×1'}`;
    drawText(context, text(bonus, 118, 165, { size: 5, color: COLORS.cream, maxWidth: 136 }));
}

function drawStanding(context, results, now) {
    drawText(context, text("TODAY'S LEADERBOARD", 266, 121, { size: 5.5, bold: true, color: COLORS.muted }));
    const daily = results.standings?.daily;
    if (!daily) {
        const waiting = results.standingsStatus === 'unavailable' ? 'Leaderboard unavailable' : 'Saving score…';
        drawReelWindow(context);
        drawText(context, text('?', REEL.x + REEL.w / 2, REEL.y + REEL.h / 2 + 1, { size: 14, bold: true, color: COLORS.muted }));
        drawText(context, text(waiting, 266, 162, { size: 5.5, color: COLORS.muted }));
        return;
    }
    const elapsed = now - results.standingsShownAt;
    const value = rankReelValue(rankReelStart(daily.rank, daily.entries), daily.rank, elapsed);
    const landed = elapsed >= RANK_SPIN_MS;
    drawText(context, text('#', REEL.x - 7, REEL.y + REEL.h / 2 + 1, { size: 14, bold: true, color: COLORS.goldText, shadow: true }));
    drawReelWindow(context, landed ? Math.max(0, 1 - (elapsed - RANK_SPIN_MS) / LANDING_GLOW_MS) : 0);
    drawReel(context, value);

    if (landed) {
        const caption = daily.isPersonalBest ? 'New personal best today!'
            : `Your best today: ${formatPoints(daily.bestScore)}`;
        drawText(context, text(caption, 266, 160, { size: 5.5, bold: daily.isPersonalBest, color: daily.isPersonalBest ? COLORS.ready : COLORS.cream }));
        const weekly = results.standings.weekly;
        if (weekly) {
            drawText(context, text(`#${weekly.rank} of ${weekly.entries} this week · ${daily.entries} player${daily.entries === 1 ? '' : 's'} today`,
                266, 168, { size: 5, color: COLORS.muted, maxWidth: 136 }));
        }
    }
}

// glow fades from 1 to 0 just after the reel lands.
function drawReelWindow(context, glow = 0) {
    drawFrame(context, REEL.x, REEL.y, REEL.w, REEL.h, COLORS.fieldFill, glow > 0 ? COLORS.focus : COLORS.gold);
    if (glow > 0) {
        context.save();
        context.globalAlpha = glow * 0.6;
        context.strokeStyle = COLORS.focus;
        context.lineWidth = 2;
        context.strokeRect(REEL.x - 4, REEL.y - 4, REEL.w + 8, REEL.h + 8);
        context.restore();
    }
}

// Two numbers roll through the window: the current one slides down and out as the
// next-better rank slides in from the top, like a slot machine reel.
function drawReel(context, value) {
    const lower = Math.floor(value);
    const progress = 1 - (value - lower); // 0 → 1 as the reel moves from lower + 1 to lower
    const centerY = REEL.y + REEL.h / 2 + 1;
    const centerX = REEL.x + REEL.w / 2;
    context.save();
    context.beginPath();
    context.rect(REEL.x, REEL.y, REEL.w, REEL.h);
    context.clip();
    const style = { size: 18, bold: true, color: COLORS.goldText, shadow: true };
    if (value > lower) drawText(context, text(String(lower + 1), centerX, centerY + progress * REEL.h, style));
    drawText(context, text(String(lower), centerX, centerY - REEL.h + progress * REEL.h, style));
    // Shade the reel's top and bottom so numbers appear to curve away.
    for (const [y, from, to] of [[REEL.y, 0.75, 0], [REEL.y + REEL.h - 7, 0, 0.75]]) {
        const gradient = context.createLinearGradient(0, y, 0, y + 7);
        gradient.addColorStop(0, `rgb(42 15 11 / ${from})`);
        gradient.addColorStop(1, `rgb(42 15 11 / ${to})`);
        context.fillStyle = gradient;
        context.fillRect(REEL.x, y, REEL.w, 7);
    }
    context.restore();
}

function drawScaledSprite(context, atlas, sprite, x, y, scale) {
    context.save();
    context.translate(x, y);
    context.scale(scale, scale);
    drawSprite(context, atlas, sprite, 0, 0);
    context.restore();
}

function formatPoints(points) {
    return Number.isInteger(points) ? String(points) : points.toFixed(1);
}
