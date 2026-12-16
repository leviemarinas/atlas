/**
 * The order bonuses use the non-taxable Bonus Threshold in.
 *
 * 11 Dec 2026: the Bonus Hierarchy page (Services Information › Payroll) was removed. Bonuses use the
 * threshold oldest Bonus Configuration first (Date Created), and a payroll transaction may drag them
 * into another order for itself (config.bonusOrder).
 */
import { readActiveCompanyId } from './companyRepository';
import { readServiceConfiguration } from './serviceModules';
import { byCreation } from './creationOrder.js';

/** The bonus types of the company's active Bonus Configurations, oldest first (a type takes the date of its oldest configuration). */
export function bonusOrderOldestFirst(companyId = readActiveCompanyId()) {
  const seen = new Set();
  return readServiceConfiguration('bonuses', companyId).filter(record => (record.status || 'Active') === 'Active').sort(byCreation)
    .map(record => record.type).filter(type => type && !seen.has(type) && seen.add(type));
}

/**
 * The order dragged on a payroll transaction (config.bonusOrder); bonuses it does not list follow
 * oldest first, and ones no longer set up are dropped. With no order of its own, oldest first applies.
 */
export function withTransactionOrder(transactionOrder, baseOrder) {
  if (!Array.isArray(transactionOrder)) return baseOrder;
  return [...transactionOrder.filter(type => baseOrder.includes(type)), ...baseOrder.filter(type => !transactionOrder.includes(type))];
}
