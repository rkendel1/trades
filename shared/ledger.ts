/** Position accounting from fills. One rule set for live, paper, simulation and backtests. */
import type { Fill, Position } from "./types.js";

export const emptyPosition = (instrumentId: string): Position => ({ instrumentId, qty: 0, avgPrice: 0, realizedPnl: 0, fees: 0 });

const EPS = 1e-12;

/**
 * Apply a fill to a position (signed quantity: long > 0, short < 0). Reducing realizes P&L against the average
 * entry price; crossing zero closes the old side and opens the new one at the fill price.
 * Fees are tracked separately and also subtracted from realized P&L.
 */
export function applyFill(position: Position, fill: Fill): { position: Position; realized: number } {
  const signed = fill.side === "buy" ? fill.qty : -fill.qty;
  const p = { ...position };
  let realized = 0;
  if (Math.abs(p.qty) < EPS || Math.sign(p.qty) === Math.sign(signed)) {
    const newQty = p.qty + signed;
    p.avgPrice = Math.abs(newQty) < EPS ? 0 : (p.avgPrice * Math.abs(p.qty) + fill.price * Math.abs(signed)) / Math.abs(newQty);
    p.qty = newQty;
  } else {
    const closing = Math.min(Math.abs(signed), Math.abs(p.qty));
    realized = closing * (fill.price - p.avgPrice) * Math.sign(p.qty);
    const newQty = p.qty + signed;
    if (Math.abs(newQty) < EPS) {
      p.qty = 0;
      p.avgPrice = 0;
    } else if (Math.sign(newQty) !== Math.sign(p.qty)) {
      p.qty = newQty;
      p.avgPrice = fill.price;
    } else {
      p.qty = newQty;
    }
  }
  realized -= fill.fee;
  p.realizedPnl += realized;
  p.fees += fill.fee;
  if (Math.abs(p.qty) < EPS) p.qty = 0;
  return { position: p, realized };
}

/** Cash change from a fill in the quote currency (buying spends, selling receives; the fee is always paid). */
export const cashDelta = (fill: Fill) => (fill.side === "buy" ? -fill.qty * fill.price : fill.qty * fill.price) - fill.fee;

export const unrealized = (p: Position, mark: number) => (p.qty === 0 ? 0 : p.qty * (mark - p.avgPrice));
