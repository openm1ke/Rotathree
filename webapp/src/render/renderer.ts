import { EMPTY } from '../game/board';
import { fallSeconds, gridSize, type GameConfig } from '../game/config';
import type { GameEngine, GameState } from '../game/engine';
import { worldToView } from '../game/glass';
import type { IncomingPiece } from '../game/incoming';
import { isHorizontal, pieceDepth, pieceWidth, type BlockColor, type Piece } from '../game/piece';
import { SIDES, type Side } from '../game/side';
import type { Effects } from './effects';
import { fieldViewport, nextPiecePreviewRect } from './viewport';
import { LANDING_OPACITY } from './blockLook';
import { Batch, Lines } from './batch';
import { THEME, currentSkin, rgba, tonesOf } from './theme';

const QUARTER = Math.PI / 2;

/** Cosine and sine of 0, 1, 2 and 3 quarter turns, exactly. `Math.cos` of a
 * quarter turn is 6e-17, not 0, and that is enough to push every block off
 * the pixel grid. */
const QUARTER_COS = [1, 0, -1, 0] as const;
const QUARTER_SIN = [0, 1, 0, -1] as const;

/** The cross is drawn a touch smaller than its canvas so that glows and the
 * recoil of a hard drop are not clipped at the edges. */
const FIT = 0.965;

const WELL_BLUR = 18;
const HALO_BLUR = 14;

const ARM_FILL = 'rgba(255, 255, 255, 0.022)';
const ARM_GRID = 'rgba(255, 255, 255, 0.045)';
const CENTRE_FILL = 'rgba(255, 255, 255, 0.05)';
const CENTRE_GRID = 'rgba(255, 255, 255, 0.07)';
const OUTLINE = 'rgba(255, 255, 255, 0.16)';
const CENTRE_OUTLINE = 'rgba(255, 255, 255, 0.22)';
const ICE = '240, 250, 255';

/** Where a click landed, in the turned view: a screen slot (0 = the active
 * arm on top, then clockwise), the centre, or nothing. */
export type ClickZone = Side | 'center' | null;

type Landing = Effects['landings'][number];

/** WebGL field. All positions are in cells until Batch applies the camera.
 * Countdown labels are DOM text, so they use the game's actual font. */
export class GameRenderer {
  private readonly ctx: Batch;
  private readonly timers = new Map<Side, HTMLSpanElement>();
  private cssSize = 0;
  /** Side of the canvas in device pixels; always even. */
  private pixels = 0;

  private pathKey = '';
  private armGrid!: Lines;
  private centreGrid!: Lines;
  private armOutline!: Lines;
  private wallOutline!: Lines;
  private previewOutline!: Lines;
  private previewGrid!: Lines;
  // Reused by the pass that has to know which cells are in motion.
  private readonly moving = new Set<number>();
  private readonly landing = new Map<number, Landing>();

  // ------------------------------------------------ the frame being drawn
  private n = 0;
  private arm = 0;
  private half = 0;
  private reach = 0;
  private grid = 0;
  /** One CSS pixel, in cells. */
  private px = 1;
  /** Scale and origin of the cross on the canvas, in device pixels. */
  private s = 1;
  private tx = 0;
  private ty = 0;
  /** True once a turn is over: frames are then at whole quarter turns. */
  private atRest = true;
  /** The quarter turn the cross is settling on, 0..3. */
  private turnsQ = 0;
  /** Cosine and sine of each glass's frame on the screen. */
  private readonly cos = [1, 0, -1, 0];
  private readonly sin = [0, 1, 0, -1];
  /** What is left of the turn: blocks stay upright at the end of it. */
  private dcos = 1;
  private dsin = 0;
  /** Whether the canvas is in the transform of `base()` right now. */
  private based = false;
  private visible: readonly Side[] = [];
  private viewAngle = 0;
  private grow = 1;
  private ambientTime = 0;
  private reduceMotion = false;
  private fieldBackground = true;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = new Batch(canvas);
  }

  dispose() {
    this.ctx.dispose();
    for (const label of this.timers.values()) label.remove();
  }

  /** Sets the square canvas to `cssSize` logical pixels, drawn at `dpr`
   * device pixels each. */
  resize(cssSize: number, dpr: number): void {
    this.cssSize = cssSize;
    // An even number keeps the centre of the cross on a pixel boundary.
    const pixels = Math.max(2, 2 * Math.round((cssSize * dpr) / 2));
    if (this.canvas.width !== pixels) this.canvas.width = pixels;
    if (this.canvas.height !== pixels) this.canvas.height = pixels;
    this.pixels = pixels;
  }

  /** Hit testing uses the exact camera transform of the last drawn frame. */
  zoneAt(x: number, y: number, config: GameConfig): ClickZone {
    if (this.cssSize <= 0) return null;
    const ratio = this.pixels / this.cssSize;
    const cx = (x * ratio - this.tx) / this.s, cy = (y * ratio - this.ty) / this.s;
    const c = Math.cos(this.viewAngle), s = Math.sin(this.viewAngle);
    const wx = c * cx + s * cy, wy = -s * cx + c * cy;
    const half = config.boardSize / 2, reach = half + config.armLength;
    if (Math.abs(wx) <= half && Math.abs(wy) <= half) return 'center';
    for (const side of this.visible) {
      const turn = side * QUARTER, cos = Math.cos(turn), sin = Math.sin(turn);
      const rx = cos * wx + sin * wy, ry = -sin * wx + cos * wy;
      if (Math.abs(rx) <= half && ry <= -half && ry >= -reach)
        return (((side + Math.round(this.viewAngle / QUARTER)) % 4 + 4) % 4) as Side;
    }
    return null;
  }

  draw(engine: GameEngine, fx: Effects, reduceMotion = false, focusSingleGlass = false, showNextPiece = false, nextPieceOpacity = 1): void {
    const { ctx, pixels } = this;
    if (pixels < 2 || this.cssSize <= 0) return;
    const config = engine.config;
    const state = engine.state;
    const grid = gridSize(config);
    const viewport = fieldViewport(config.boardSize, config.armLength, engine.sides, fx.viewAngle,
      state.phase === 'building' ? state.buildingSide : null,
      state.phaseDuration > 0 ? state.phaseElapsed / state.phaseDuration : 1, reduceMotion, focusSingleGlass, showNextPiece);
    const unit = Math.max(1, Math.floor(pixels * FIT / viewport.span));
    this.grow = viewport.grow;
    this.ambientTime = fx.clock;
    this.reduceMotion = reduceMotion;
    this.fieldBackground = fx.fieldBackground;
    this.visible = engine.sides;
    this.viewAngle = fx.viewAngle;
    const scale = pixels / this.cssSize;

    this.n = config.boardSize;
    this.arm = config.armLength;
    this.half = this.n / 2;
    this.reach = this.half + this.arm;
    this.grid = grid;
    this.px = scale / unit;
    this.ensurePaths();

    // Where each glass's frame points on the screen. At rest that is a whole
    // number of quarter turns, and it is written down exactly.
    const delta = fx.viewAngle - fx.targetTurns * QUARTER;
    const atRest = Math.abs(delta) < 1e-7;
    this.atRest = atRest;
    this.turnsQ = ((Math.round(fx.targetTurns) % 4) + 4) % 4;
    for (let frame = 0; frame < 4; frame++) {
      if (atRest) {
        const q = (this.turnsQ + frame) & 3;
        this.cos[frame] = QUARTER_COS[q];
        this.sin[frame] = QUARTER_SIN[q];
      } else {
        const angle = fx.viewAngle + frame * QUARTER;
        this.cos[frame] = Math.cos(angle);
        this.sin[frame] = Math.sin(angle);
      }
    }
    this.dcos = atRest ? 1 : Math.cos(delta);
    this.dsin = atRest ? 0 : Math.sin(delta);
    // Combo pulses stay inside the fitted camera and zoom about its center.
    this.s = Math.min(unit * (1 + fx.punch), pixels * 0.985 / viewport.span);
    const nudge = pixels / grid;
    this.tx = Math.round(pixels / 2 - viewport.cx * this.s) + (fx.kickX + fx.shakeX) * nudge;
    this.ty = Math.round(pixels / 2 - viewport.cy * this.s) + (fx.kickY + fx.shakeY) * nudge;

    ctx.begin();
    this.based = false;
    this.drawField(engine.sides, 1 - 0.7 * fx.turnMotion, state);
    this.drawActiveGlass(fx);
    for (const side of SIDES) this.drawCrowdedWarning(engine, fx, side);
    for (const beam of fx.beams) this.drawBeam(beam);
    for (const piece of state.incoming.values()) this.drawAim(engine, fx, piece);
    this.drawSettled(engine, fx);
    this.frame(0);
    this.drawRings(fx);
    this.drawFlashes(fx);
    this.drawParticles(fx);
    for (const piece of state.incoming.values()) this.drawIncoming(engine, fx, piece);
    this.drawDrop(state);
    if (showNextPiece) this.drawNextPieces(engine, nextPieceOpacity);

    ctx.flush();
    for (const label of this.timers.values()) label.hidden = true;
    for (const piece of state.incoming.values()) this.drawCountdown(engine, fx, piece, scale);
  }

  // ----------------------------------------------------------- transforms

  private drawNextPieces(engine: GameEngine, opacity: number): void {
    const { ctx } = this;
    const rect = nextPiecePreviewRect(this.n, this.arm);
    ctx.globalAlpha = Math.max(0.1, Math.min(1, opacity));
    for (const side of engine.sides) {
      const piece = engine.incoming.nextPieceAt(side);
      if (!piece) continue;
      this.frame(side);
      const active = side === engine.activeSide;
      ctx.fillStyle = 'rgba(74, 113, 138, 0.16)';
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height, .18);
      ctx.lineWidth = this.px * 0.6;
      ctx.strokeStyle = 'rgba(120, 205, 255, 0.12)';
      ctx.stroke(this.previewGrid);
      ctx.lineWidth = this.px;
      ctx.strokeStyle = active ? 'rgba(240, 250, 255, 0.55)' : 'rgba(240, 250, 255, 0.28)';
      ctx.stroke(this.previewOutline);
      const step = (rect.width - 0.6) / piece.colors.length;
      piece.colors.forEach((color, i) => {
        this.block(color, rect.x + 0.3 + (i + 0.5) * step, rect.y + rect.height / 2, side, step * 0.88, step * 0.88);
      });
    }
    ctx.globalAlpha = 1;
  }

  /** Draws in the frame of glass `frame`: its arm on top, cells as units. */
  private frame(frame: number): void {
    const { s } = this;
    const c = this.cos[frame];
    const n = this.sin[frame];
    this.ctx.frame(s, c, n, this.tx, this.ty);
    this.based = false;
  }

  /** Draws in screen axes, cells as units: what plain blocks are copied in. */
  private base(): void {
    this.ctx.frame(this.s, 1, 0, this.tx, this.ty);
    this.based = true;
  }

  /** Draws one block centred at (`x`, `y`) of the frame of glass `frame`
   * (0 is the world frame). Its lit edge faces the top of the screen however
   * the cross is turned, and `scaleX`/`scaleY` stretch it along that frame's
   * axes. Sets the transform it needs. */
  private block(
    color: BlockColor,
    x: number,
    y: number,
    frame: number,
    scaleX = 1,
    scaleY = 1,
    flash = 0,
  ): void {
    const { ctx } = this;
    const c = this.cos[frame];
    const n = this.sin[frame];
    const px = c * x - n * y;
    const py = n * x + c * y;
    if (this.atRest && scaleX === 1 && scaleY === 1 && flash <= 0) {
      // The common case: a plain copy, on whole pixels when nothing shakes.
      if (!this.based) this.base();
      ctx.block(px, py, 1, 1, tonesOf(color).base, currentSkin(), color);
      return;
    }
    // Stretching happens along the frame's axes, which on the screen are
    // swapped when the frame ends up a quarter turn from upright.
    const swapped = ((this.turnsQ + frame) & 1) === 1;
    ctx.frame(this.s, this.dcos, this.dsin, this.tx + this.s * px, this.ty + this.s * py);
    ctx.block(0, 0, swapped ? scaleY : scaleX, swapped ? scaleX : scaleY, tonesOf(color).base, currentSkin(), color, flash);
    this.based = false;
  }

  // ------------------------------------------------------------- playfield

  /** The lines of the field never change while the board keeps its shape. */
  private ensurePaths(): void {
    const key = `${this.n}:${this.arm}`;
    if (key === this.pathKey) return;
    this.pathKey = key;
    const { n, arm, half, reach } = this;
    const p = nextPiecePreviewRect(n, arm), cut = 0.18;
    const right = p.x + p.width, bottom = p.y + p.height;
    this.previewOutline = new Lines();
    this.previewOutline.moveTo(p.x + cut, p.y);
    this.previewOutline.lineTo(right - cut, p.y);
    this.previewOutline.lineTo(right, p.y + cut);
    this.previewOutline.lineTo(right, bottom - cut);
    this.previewOutline.lineTo(right - cut, bottom);
    this.previewOutline.lineTo(p.x + cut, bottom);
    this.previewOutline.lineTo(p.x, bottom - cut);
    this.previewOutline.lineTo(p.x, p.y + cut);
    this.previewOutline.lineTo(p.x + cut, p.y);
    this.previewGrid = new Lines();
    for (let x = Math.ceil(p.x); x < right; x++) {
      this.previewGrid.moveTo(x, p.y + 0.05); this.previewGrid.lineTo(x, bottom - 0.05);
    }
    for (let y = Math.ceil(p.y); y < bottom; y++) {
      this.previewGrid.moveTo(p.x + 0.05, y); this.previewGrid.lineTo(right - 0.05, y);
    }

    this.armGrid = new Lines();
    for (let i = 1; i < n; i++) {
      this.armGrid.moveTo(-half + i, -reach);
      this.armGrid.lineTo(-half + i, -half);
    }
    for (let j = 1; j < arm; j++) {
      this.armGrid.moveTo(-half, -reach + j);
      this.armGrid.lineTo(half, -reach + j);
    }

    this.centreGrid = new Lines();
    for (let i = 1; i < n; i++) {
      this.centreGrid.moveTo(-half + i, -half);
      this.centreGrid.lineTo(-half + i, half);
      this.centreGrid.moveTo(-half, -half + i);
      this.centreGrid.lineTo(half, -half + i);
    }

    this.armOutline = new Lines();
    this.armOutline.moveTo(-half, -half);
    this.armOutline.lineTo(-half, -reach);
    this.armOutline.lineTo(half, -reach);
    this.armOutline.lineTo(half, -half);

    this.wallOutline = new Lines();
    this.wallOutline.moveTo(-half, -half);
    this.wallOutline.lineTo(half, -half);
  }

  /** The cross: the central square and the arm of every glass in play. A
   * glass being built grows out of the centre. `lines` fades the grid while
   * the cross is turning. */
  private drawField(sides: readonly Side[], lines: number, state: GameState): void {
    const { ctx, n, arm, half, reach, px } = this;
    const building = state.phase === 'building' ? state.buildingSide : null;
    const grow = this.grow;
    const far = half + arm * grow;

    ctx.lineWidth = px;
    for (const side of sides) {
      this.frame(side);
      ctx.fillStyle = ARM_FILL;
      ctx.strokeStyle = ARM_GRID;
      if (side !== building) {
        ctx.fillRect(-half, -reach, n, arm);
        this.drawAmbient(side, reach);
        ctx.globalAlpha = lines;
        ctx.stroke(this.armGrid);
      } else {
        ctx.fillRect(-half, -far, n, far - half);
        this.drawAmbient(side, far);
        ctx.globalAlpha = lines;
        ctx.beginPath();
        for (let i = 1; i < n; i++) {
          ctx.moveTo(-half + i, -far);
          ctx.lineTo(-half + i, -half);
        }
        for (let j = 1; j < arm; j++) {
          const y = -reach + j;
          if (y < -far) continue;
          ctx.moveTo(-half, y);
          ctx.lineTo(half, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    this.frame(0);
    ctx.fillStyle = CENTRE_FILL;
    ctx.fillRect(-half, -half, n, n);
    ctx.globalAlpha = lines;
    ctx.strokeStyle = CENTRE_GRID;
    ctx.stroke(this.centreGrid);
    ctx.globalAlpha = 1;

    // Outline of the whole cross — an arm where a glass is in play, the wall
    // of the centre where there is none — and of the centre, brighter.
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.5 * px;

    for (const side of SIDES) {
      this.frame(side);
      if (!sides.includes(side)) {
        ctx.stroke(this.wallOutline);
      } else if (side !== building) {
        ctx.stroke(this.armOutline);
      } else {
        ctx.beginPath();
        ctx.moveTo(-half, -half);
        ctx.lineTo(-half, -far);
        ctx.lineTo(half, -far);
        ctx.lineTo(half, -half);
        ctx.stroke();
      }
    }
    if (building !== null) {
      // The leading edge of the glass that is growing.
      this.frame(building);
      ctx.strokeStyle = rgba(THEME.accent, 0.9 * (1 - grow));
      ctx.lineWidth = 3 * px;
      ctx.beginPath();
      ctx.moveTo(-half, -far);
      ctx.lineTo(half, -far);
      ctx.stroke();
      ctx.lineWidth = 1.5 * px;
    }
    this.frame(0);
    ctx.strokeStyle = CENTRE_OUTLINE;
    ctx.strokeRect(-half, -half, n, n);
  }

  /** World-side motifs stay with their glass and share the paused effects clock. */
  private drawAmbient(side: Side, far: number): void {
    if (this.reduceMotion || !this.fieldBackground) return;
    const { ctx, half, n, arm, reach, ambientTime: t } = this;
    const colours = ['#36a9ff', '#8f5bff', '#2ee6f0', '#ff9a2e'];
    ctx.clipRect(-half, -far, n, far - half);
    const previousWidth = ctx.lineWidth;
    const previousStroke = ctx.strokeStyle;
    ctx.lineWidth = this.px;
    ctx.strokeStyle = colours[side];
    ctx.globalAlpha = .10;
    switch (side) {
      case 0:
        for (let lane = 0; lane < 3; lane++) {
          ctx.beginPath();
          for (let j = 0; j <= 16; j++) {
            const y = -reach + arm * j / 16;
            const x = -half + n * (lane + 1) / 4 + .35 * Math.sin(t * .45 + j * .4 + lane);
            if (j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        break;
      case 1:
        for (let i = 0; i < 4; i++) {
          const pulse = (t / 12 + i / 4) % 1;
          const radius = n * .15 + pulse * arm * .7;
          ctx.globalAlpha = .13 * (1 - pulse);
          ctx.strokeRect(-radius, -half - arm * .55 - radius, radius * 2, radius * 2);
        }
        break;
      case 2:
        for (let wave = 0; wave < 5; wave++) {
          const y = -reach + ((t / 18 + wave / 5) % 1) * arm;
          ctx.beginPath();
          for (let j = 0; j <= 16; j++) {
            const x = -half + n * j / 16;
            const yy = y + .45 * Math.sin(j * .35 + t * .35);
            if (j === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
          }
          ctx.stroke();
        }
        break;
      case 3:
        for (let i = 0; i < 5; i++) {
          const fall = (t / 24 + i / 5) % 1;
          const edge = 1.1 + (i % 3) * .35;
          const x = Math.sin(i * 2.4 + t * .15) * n * .28;
          ctx.strokeRect(x-edge/2, -reach + fall * arm - edge/2, edge, edge, 0, 0, t * .08 + i * .6);
        }
        break;
    }
    ctx.endClip();
    ctx.globalAlpha = 1;
    ctx.lineWidth = previousWidth;
    ctx.strokeStyle = previousStroke;
  }

  /** Bars of light over the popped lines, and the wash of a triple clear. */
  private drawFlashes(fx: Effects): void {
    const { ctx, grid } = this;
    for (const flash of fx.flashes) {
      ctx.globalAlpha = 0.85 * (1 - flash.age / flash.life);
      ctx.fillStyle = flash.color;
      ctx.fillRect(flash.x0, flash.y0, flash.x1 - flash.x0, flash.y1 - flash.y0);
    }
    ctx.fillStyle = '#ffffff';
    for (const veil of fx.veils) {
      ctx.globalAlpha = 0.22 * (1 - veil.age / veil.life);
      ctx.fillRect(-grid, -grid, grid * 2, grid * 2);
    }
    ctx.globalAlpha = 1;
  }

  /** The glass being steered glows; the glow moves over as the cross turns. */
  private drawActiveGlass(fx: Effects): void {
    const { ctx, half, reach, n, px } = this;
    for (const side of SIDES) {
      const lit = fx.activeness[side];
      if (lit < 0.01) continue;
      this.frame(side);
      ctx.globalAlpha = lit;
      ctx.wash(-half, -reach, n, reach + half, rgba(THEME.accent, .13), .035);
      ctx.strokeStyle = rgba(ICE, .95);
      ctx.lineWidth = 2.2 * px;
      for (const x of [-half, half]) ctx.line(x, -reach, x, half, WELL_BLUR);
      ctx.lineWidth = 4.5 * px;
      ctx.line(-half, half, half, half, WELL_BLUR);
      ctx.globalAlpha = 1;
    }
  }

  /** A glass that is nearly full up to its far end pulses red there. */
  private drawCrowdedWarning(engine: GameEngine, fx: Effects, side: Side): void {
    if (engine.isGameOver ? engine.state.gameOverSide !== side : !engine.isCrowded(side)) return;
    const { ctx, n, arm, half, reach } = this;
    const pulse = engine.isGameOver ? 1 : 0.5 + 0.5 * Math.sin(fx.clock * 9);
    this.frame(side);
    ctx.wash(-half, -reach, n, arm, rgba(THEME.danger, .1 + .2 * pulse), .02);
    ctx.lineWidth = 3 * this.px;
    ctx.strokeStyle = rgba(THEME.danger, .5 + .5 * pulse);
    ctx.line(-half, -reach, half, -reach, HALO_BLUR);
  }

  /** The streak a hard drop leaves down its lane. */
  private drawBeam(beam: Effects['beams'][number]): void {
    const { ctx, half, reach } = this;
    const t = beam.age / beam.life;
    const fade = (1 - t) * (1 - t);
    const left = -half + beam.column;
    const top = -reach + beam.fromRow;
    const bottom = -reach + beam.toRow;
    if (bottom <= top) return;
    this.frame(beam.side);
    ctx.wash(left, top, beam.width, bottom - top, rgba('255,255,255', 0), .34 * fade);
  }

  /** A translucent copy of the stick at rest, dimmer in inactive glasses. */
  private drawAim(engine: GameEngine, fx: Effects, piece: IncomingPiece): void {
    const rest = engine.restRow(piece.side);
    if (rest === null || rest === piece.row || engine.isGameOver) return;
    const lit = fx.activeness[piece.side];
    const urgent = (engine.secondsToLock(piece.side) ?? 99) < 6;
    const strength = Math.max(lit, urgent ? 0.4 : 0.16);

    const { ctx, half, reach } = this;
    const stick = piece.piece;
    const left = -half + piece.column;
    const width = pieceWidth(stick);
    const top = -reach + piece.row - fx.slideLeft(piece) + pieceDepth(stick);
    const bottom = -reach + rest;

    if (lit > 0.05 && bottom > top) {
      this.frame(piece.side);
      ctx.wash(left, top, width, bottom - top, rgba('255,255,255', .02 * lit), .085 * lit);
    }
    ctx.globalAlpha = LANDING_OPACITY * strength;
    this.stick(stick, left, bottom, piece.side);
    ctx.globalAlpha = 1;
  }

  // ----------------------------------------------------------------- blocks

  private drawSettled(engine: GameEngine, fx: Effects): void {
    const state = engine.state;
    const board = state.board;
    const size = board.size;
    // Centre of the cell in the top left corner of the grid.
    const origin = -this.grid / 2 + 0.5;
    const matched = state.activeMatch?.cells;

    if (state.moves.length === 0 && fx.landings.length === 0) {
      // Nothing is falling or landing: every block is where the board says.
      for (let row = 0, index = 0; row < size; row++) {
        for (let col = 0; col < size; col++, index++) {
          const color = board.atIndex(index);
          if (color === EMPTY || (matched !== undefined && matched.has(index))) continue;
          this.block(color as BlockColor, origin + col, origin + row, 0);
        }
      }
    } else {
      const moving = this.moving;
      moving.clear();
      for (const move of state.moves) moving.add(board.index(move.to.row, move.to.col));

      // Cells still reacting to a landing are drawn in their own pass.
      const landing = this.landing;
      landing.clear();
      for (const effect of fx.landings) {
        for (const cell of effect.placement.cells) {
          const index = board.index(cell.row, cell.col);
          if (board.atIndex(index) === cell.color && !matched?.has(index) && !moving.has(index)) {
            landing.set(index, effect);
          }
        }
      }

      for (let row = 0, index = 0; row < size; row++) {
        for (let col = 0; col < size; col++, index++) {
          const color = board.atIndex(index);
          if (color === EMPTY) continue;
          if (matched?.has(index) || moving.has(index) || landing.has(index)) continue;
          this.block(color as BlockColor, origin + col, origin + row, 0);
        }
      }

      // Falling: each block accelerates over its own distance, so short
      // falls land first, and wobbles once when it arrives.
      const side = state.activeSide;
      for (const move of state.moves) {
        const from = worldToView(move.from.row, move.from.col, side, size);
        const to = worldToView(move.to.row, move.to.col, side, size);
        const flight = fallSeconds(engine.config, move.distance);
        const t = Math.min(1, state.phaseElapsed / flight);
        const row = from.row + (to.row - from.row) * t * t;
        let scaleX = 1;
        let scaleY = 1 + 0.12 * Math.sin(t * Math.PI);
        if (t >= 1) {
          const b = Math.min(1, (state.phaseElapsed - flight) / engine.config.fallBounceSeconds);
          const wave = Math.sin(b * Math.PI) * (1 - b);
          scaleY = 1 - 0.3 * wave;
          scaleX = 1 + 0.16 * wave;
        }
        this.block(
          move.color,
          origin + to.col,
          origin + row + 0.44 * (1 - Math.min(scaleY, 1)),
          side,
          scaleX,
          scaleY,
        );
      }

      // Landing: a white flash, and after a hard drop a squash along the fall.
      for (const effect of fx.landings) {
        const u = effect.age / effect.life;
        const wave = effect.dropped ? Math.sin(u * Math.PI * 2) * (1 - u) : 0;
        const scaleY = 1 - 0.26 * wave;
        const scaleX = 1 + 0.15 * wave;
        const frame = effect.placement.side;
        for (const cell of effect.placement.cells) {
          if (landing.get(board.index(cell.row, cell.col)) !== effect) continue;
          const local = worldToView(cell.row, cell.col, frame, size);
          this.block(
            cell.color,
            origin + local.col,
            origin + local.row + 0.44 * (1 - Math.min(scaleY, 1)),
            frame,
            scaleX,
            scaleY,
            fx.explosion === 'off' ? 0 : 0.85 * (1 - u) * (1 - u),
          );
        }
      }
    }

    // Match: flash to white and swell, then collapse while shards fly off.
    if (matched !== undefined && matched.size > 0 && (fx.explosion !== 'off' || state.phase !== 'clearing')) {
      const t = state.phaseDuration > 0 ? Math.min(1, state.phaseElapsed / state.phaseDuration) : 1;
      const popping = state.phase === 'clearing';
      const scale = fx.explosion === 'off' ? 1 : popping ? 1.22 * Math.max(0, 1 - t * 1.7) : 1 + 0.22 * (1 - (1 - t) * (1 - t));
      const flash = fx.explosion === 'off' ? 0 : popping ? 1 : 0.3 + 0.7 * t;
      if (scale > 0.01) {
        for (const index of matched) {
          const color = board.atIndex(index);
          if (color === EMPTY) continue;
          const row = Math.floor(index / size);
          this.block(color as BlockColor, origin + (index - row * size), origin + row, 0, scale, scale, flash);
        }
      }
    }
  }

  private drawRings(fx: Effects): void {
    const { ctx, px } = this;
    for (const ring of fx.rings) {
      if (ring.age < 0) continue;
      const t = ring.age / ring.life;
      const eased = 1 - (1 - t) * (1 - t);
      const radius = .3 + ring.reach * eased;
      ctx.globalAlpha = 0.75 * (1 - t);
      ctx.strokeStyle = ring.color;
      ctx.lineWidth = Math.max(px, 0.16 * (1 - t));
      ctx.strokeRect(ring.x-radius, ring.y-radius, radius*2, radius*2, radius);
    }
    ctx.globalAlpha = 1;
  }

  private drawParticles(fx: Effects): void {
    const { ctx } = this;
    let color = '';
    for (const particle of fx.particles) {
      const strength = 1 - particle.age / particle.life;
      const size = particle.size * (0.4 + 0.6 * strength);
      ctx.globalAlpha = strength;
      if (particle.color !== color) {
        color = particle.color;
        ctx.fillStyle = color;
      }
      ctx.fillRect(particle.x - size / 2, particle.y - size / 2, size, size);
    }
    ctx.globalAlpha = 1;
  }

  private drawIncoming(engine: GameEngine, fx: Effects, piece: IncomingPiece): void {
    const { half, reach } = this;
    const side = piece.side;
    const stick = piece.piece;
    const lit = fx.activeness[side];
    const secondsLeft = engine.secondsToLock(side) ?? 0;
    const urgent = secondsLeft < 3;

    const top = -reach + piece.row - fx.slideLeft(piece);
    const left = -half + piece.column;

    // Halo: white for the piece being steered, coloured when time runs out.
    const strength = Math.max(lit, urgent ? 0.85 : 0);
    if (strength > 0.02) {
      const warn = urgent && lit < 0.5;
      const pulse = warn ? 0.6 + 0.4 * Math.sin(fx.clock * 10) : 1;
      this.frame(side);
      this.ctx.lineWidth = 1.8 * this.px;
      this.ctx.strokeStyle = rgba(warn ? urgencyColor(secondsLeft) : ICE, .95 * strength * pulse);
      const lying = isHorizontal(stick);
      for (let i = 0; i < stick.colors.length; i++) {
        this.ctx.outline(left + (lying ? i : 0) + .5, top + (lying ? 0 : i) + .5, currentSkin(), HALO_BLUR);
      }
    }

    this.stick(stick, left, top, side);
  }

  /** The squares of a stick whose top left cell is at (`left`, `top`) of the
   * frame of glass `frame`. */
  private stick(piece: Piece, left: number, top: number, frame: number, scaleY = 1, flash = 0): void {
    const count = piece.colors.length;
    const lying = isHorizontal(piece);
    const flipped = piece.orientation >= 2;
    for (let i = 0; i < count; i++) {
      const along = flipped ? count - 1 - i : i;
      this.block(
        piece.colors[i],
        left + (lying ? along : 0) + 0.5,
        top + (lying ? 0 : along) + 0.5,
        frame,
        1,
        scaleY,
        flash,
      );
    }
  }

  /** A hard-dropped piece streaking down to where it lands. */
  private drawDrop(state: GameState): void {
    const drop = state.drop;
    if (!drop) return;
    const t = state.phaseDuration > 0 ? Math.min(1, state.phaseElapsed / state.phaseDuration) : 1;
    const row = drop.startRow + (drop.placement.row - drop.startRow) * t * t;
    this.stick(
      drop.placement.piece,
      -this.half + drop.placement.column,
      -this.reach + row,
      drop.placement.side,
      1 + 0.18 * t,
      0.25 * t,
    );
  }

  /** Seconds until a piece locks by itself, written upright beside it. Drawn
   * straight in device pixels, after everything else. */
  private drawCountdown(engine: GameEngine, fx: Effects, piece: IncomingPiece, scale: number): void {
    if (engine.isGameOver) return;
    const secondsLeft = engine.secondsToLock(piece.side) ?? 0;
    const lit = fx.activeness[piece.side];
    // The piece being steered only needs its timer when it is about to lock.
    if (lit > 0.5 && secondsLeft >= 3) return;

    // A point just beyond the left end of the piece, in its glass's frame,
    // turned with its glass and with the cross.
    const localX = -this.half + piece.column - 0.75;
    const localY = -this.reach + piece.row - fx.slideLeft(piece) + pieceDepth(piece.piece) / 2;
    const c = this.cos[piece.side];
    const n = this.sin[piece.side];
    const x = this.tx + (localX * c - localY * n) * this.s;
    const y = this.ty + (localX * n + localY * c) * this.s;

    const size = Math.max(10, (this.cssSize / this.grid) * 0.72) * scale;
    let label = this.timers.get(piece.side);
    if (!label) {
      label = document.createElement('span');
      label.style.cssText = 'position:absolute;transform:translate(-50%,-50%);pointer-events:none;white-space:nowrap';
      this.canvas.after(label);
      this.timers.set(piece.side, label);
    }
    label.hidden = false;
    label.style.left = (100 * x / this.pixels) + '%';
    label.style.top = (100 * y / this.pixels) + '%';
    label.style.font = (secondsLeft < 3 ? '800 ' : '600 ') + (size / scale) + 'px "Exo 2", system-ui';
    label.style.color = secondsLeft >= 3 ? CALM_TEXT : secondsLeft < 1.5 ? DANGER_TEXT : WARNING_TEXT;
    const text = secondsLeft < 10 ? secondsLeft.toFixed(1) : String(Math.round(secondsLeft));
    if (label.textContent !== text) label.textContent = text;
  }
}

const CALM_TEXT = rgba(THEME.text, 0.42);
const WARNING_TEXT = rgba(THEME.warning, 1);
const DANGER_TEXT = rgba(THEME.danger, 1);

const urgencyColor = (secondsLeft: number): string =>
  secondsLeft < 1.5 ? THEME.danger : THEME.warning;
