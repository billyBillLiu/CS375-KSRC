import { backs, drawSprite, loadAtlas, loadImage, tableSprites, tiles } from './atlas.js';
import { getDiscardDisplay } from '../game/view.js';

import { drawMenu, drawReconnectNotice } from './menu.js';
import { drawResults } from './results.js';
import { CENTER_TABLE, DISCARD_CAPACITY, HAND_TILE_HEIGHT, HAND_TILE_WIDTH, layoutPlayerHand, layoutDiscards, SPECIAL_CAPACITY, TABLE_WIDTH, TABLE_HEIGHT } from './layout.js';

export async function initializeRenderer(canvas) {
    const context = canvas.getContext('2d');
    if (!context) {
        throw new Error('Canvas rendering is unavailable.');
    }

    const [table, border, atlas] = await Promise.all([
        loadImage(`${import.meta.env.BASE_URL}assets/background_table.png`),
        loadImage(`${import.meta.env.BASE_URL}assets/background_border.png`),
        loadAtlas(),
    ]);

    let view = null;
    let menu = null;
    let reconnectNotice = null;
    let results = null;

    function draw() {
        const { width, height } = canvas.getBoundingClientRect();
        const pixelRatio = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(width * pixelRatio));
        canvas.height = Math.max(1, Math.round(height * pixelRatio));
        context.setTransform(canvas.width / TABLE_WIDTH, 0, 0,
            canvas.height / TABLE_HEIGHT, 0, 0);
        context.imageSmoothingEnabled = false;
        context.drawImage(table, 0, 0, TABLE_WIDTH, TABLE_HEIGHT);
        context.drawImage(border, 0, 0, TABLE_WIDTH, TABLE_HEIGHT);
        drawCenter();
        if (view) {
            const { centerDiscard, piles } = getDiscardDisplay(view);
            // Draw north behind both side hands, then the local hand, from every viewer's seat.
            for (const visualSeat of [2, 1, 3, 0]) {
                const seat = (view.viewerSeat + visualSeat) % 4;
                const player = view.players.find(player => player.seat === seat);
                if (!player) continue;
                const isLocal = player.seat === view.viewerSeat;
                const melds = player.melds ?? [];
                const positions = layoutPlayerHand(player.seat, view.viewerSeat, player.concealedCount, melds);
                positions.forEach(({ x, y, scale, direction, tileIndex, meldIndex }) => {
                    const isMeld = meldIndex !== null;
                    const tile = isMeld ? melds[meldIndex].tiles[tileIndex] : view.ownHand[tileIndex];
                    // Only the local concealed hand marks Gold; melds, discards and opponents stay plain.
                    const isGold = isLocal && !isMeld && tile.identity === view.goldIndicator?.identity;
                    const sprite = isMeld ? tiles[tile.identity].revealed[direction]
                        : isGold ? tiles[tile.identity].goldHand
                            : isLocal ? tiles[tile.identity].hand : backs[direction];
                    context.save();
                    context.translate(x, y);
                    context.scale(scale, scale);
                    drawSprite(context, atlas, sprite, 0, 0);
                    if (isLocal && !isMeld && tile.id === view.drawnTileId) outlineHandTile('#7fd4ff');
                    if (isLocal && !isMeld && tile.id === view.selectedTileId) outlineHandTile('#ffd34d');
                    // The demo's next scripted discard gets one pixel of the tile's own corner
                    // shading, bottom right of the face: visible to the presenter, not an audience.
                    // Sprite pixel (17, 24) is blank face on all three scripted discards.
                    if (isLocal && !isMeld && tile.id === view.demoHintTileId) {
                        context.fillStyle = '#c0a96a';
                        context.fillRect(17 - HAND_TILE_WIDTH / 2, 24 - HAND_TILE_HEIGHT / 2, 1, 1);
                    }
                    context.restore();
                });
                const discards = piles.find(pile => pile.seat === player.seat).tiles.slice(-DISCARD_CAPACITY);
                layoutDiscards(player.seat, view.viewerSeat, discards.length).forEach(({ x, y }, index) => {
                    drawScaled(tiles[discards[index].identity].discardLeft, x, y, 0.7);
                });
                if (isLocal) {
                    (player.specials ?? []).slice(0, SPECIAL_CAPACITY).forEach((tile, index) => {
                        const highlight = view.drawnSpecialIds?.includes(tile.id) ? '#7fd4ff' : null;
                        drawScaled(tiles[tile.identity].revealed.south, 16 + index * 9, 199, 0.4, highlight);
                    });
                }

            }
            if (centerDiscard) {
                drawScaled(tiles[centerDiscard.tile.identity].current, 192, 142, 0.88);
            }
        }
        if (menu) drawMenu(context, atlas, menu);
        else if (reconnectNotice) drawReconnectNotice(context, atlas, reconnectNotice);
        else if (results) drawResults(context, atlas, results, performance.now());
    }

    function drawCenter() {
        function drawPart(name) {
            const { x, y } = CENTER_TABLE[name];
            drawSprite(context, atlas, tableSprites[name], x, y);
        }
        drawPart('nestBack');
        if (view?.goldIndicator) {
            const { x, y } = CENTER_TABLE.gold;
            drawSprite(context, atlas, tiles[view.goldIndicator.identity].gold, x, y);
        }
        drawPart('nestFront');
        drawPart('sparrow');
        drawPart('wall');
        // The wall represents the remaining pile without exposing tile identities.
        if (view?.wallCount !== 0) {
            drawPart('wallFront');
            drawPart('wallBack');
        }
    }

    // Called inside a tile's translated and scaled context.
    function outlineHandTile(color, lineWidth = 1.5) {
        context.strokeStyle = color;
        context.lineWidth = lineWidth;
        context.strokeRect(-HAND_TILE_WIDTH / 2, -HAND_TILE_HEIGHT / 2, HAND_TILE_WIDTH, HAND_TILE_HEIGHT);
    }

    // Only hand-sized sprites (the specials row) pass an outline color.
    function drawScaled(sprite, x, y, scale, outlineColor = null) {
        context.save();
        context.translate(x, y);
        context.scale(scale, scale);
        drawSprite(context, atlas, sprite, 0, 0);
        if (outlineColor) outlineHandTile(outlineColor, 3);
        context.restore();
    }

    const resizeObserver = new ResizeObserver(draw);
    resizeObserver.observe(canvas);
    window.addEventListener('resize', draw);
    draw();

    return {
        setView(nextView) {
            view = nextView;
            draw();
        },
        // The lobby menu is drawn over the table; null hides it.
        setMenu(nextMenu) {
            menu = nextMenu;
            draw();
        },
        // The reconnect countdown drawn over the table during a round; null hides it.
        // The end-of-round screen; null hides it. Call again each frame while it animates.
        setResults(nextResults) {
            results = nextResults;
            draw();
        },
        setReconnectNotice(nextNotice) {
            if (nextNotice === null && reconnectNotice === null) return;
            reconnectNotice = nextNotice;
            draw();
        },
        destroy() {
            resizeObserver.disconnect();
            window.removeEventListener('resize', draw);
        },
    };
}
