import { cellCounts } from './model.js';
import { needsHuman, awaitingPickup, pickupTooltip } from './request-state.js';
import { cellWaitingItems, isPrReviewWait } from './waiting-model.js';

export function cellMetrics(ctx, cell) {
  const waitingItems = cellWaitingItems(ctx, cell);
  const picking = cell.retired || cell.snapshot ? [] : Object.values(cell.requests || {}).filter(awaitingPickup);
  const pickup = cell.retired ? 0 : cell.snapshot ? (cell.requestCounts?.pickup || 0) : picking.length;
  return {
    work: cellCounts(ctx.hive, cell),
    waitingItems,
    prNeeds: waitingItems.filter(isPrReviewWait).length,
    needs: cell.retired ? 0 : cell.snapshot ? (cell.requestCounts?.human ?? Object.values(cell.requests || {}).filter(needsHuman).length) : waitingItems.length,
    occupied: cell.occupiedCount || 0,
    working: cell.workingCount || 0,
    held: cell.heldCount || 0,
    toRead: cell.inbox?.human?.count || 0,
    toAnswer: cell.inbox?.queen?.count || 0,
    pickup,
    pickupTooltip: pickup ? (picking.length ? pickupTooltip(picking, () => cell.queenSessionId) : `${pickup} answered: waiting to be picked up`) : '',
  };
}
