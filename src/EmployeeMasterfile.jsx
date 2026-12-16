import { DateInput } from './DateInput.jsx';
import { readPayrollRounding, roundTo } from './payrollRounding.js';
import { entryProblems } from './configValidation.js';
import { PAYROLL_SECTIONS, ROSTER_SECTIONS, accumulatedComputed, basicPayPeriodProblems, loanEndFromTerms, totalOfDeduction, totalOfLoan, basicPayUsage, masterfileRowsFromHrm, recordUsage, periodsForFrequency, masterfileRowsFromRoster, readEmployeePayrollStore, writeEmployeePayrollStore } from './employeePayrollBridge.js';
import { currentRoster, employeeRoster, YTD_AS_OF } from './employeeRoster.js';
import { readHrmData } from './hrmData.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  CaretDown,
  CaretUp,
  Check,
  CheckCircle,
  Clock,
  Cube,
  DotsThreeVertical,
  DownloadSimple,
  FileCsv,
  FileXls,
  Gear,
  House,
  IdentificationCard,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  PuzzlePiece,
  SignOut,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  Trash,
  UploadSimple,
  Warning,
  ArrowRight,
  UserCircle,
  Users,
  X,
} from '@phosphor-icons/react';
import {
  AccountSettings,
  Benefits,
  Contacts,
  CustomFields,
  Documents,
  Leaves,
  MasterfileConfiguration,
  EmployeeDirectory,
  EmployeeRecord,
  PersonalDetails,
  TimeOff,
  currencyLabel,
  currencySymbol,
  employeeCurrencies,
} from './EmployeeMasterfileModules';
import { activeCurrencies } from './currencyReference.js';
import { MASTERFILE_FIELD_DEFINITIONS } from './masterfileFieldDefinitions.js';
import { RoleSwitch, useRole } from './RoleContext';
import { AUDITED_SECTIONS, logEmployeeChange, readEmployeeChanges, recordChanges } from './employeeChangeLog.js';
import { appendAuditEvent, readActiveCompanyId } from './companyRepository';
import { readComputationLibrary } from './computationGovernance.js';
import { allowanceRates, basicPayRates, loanInterest, localToday } from './formulaReplacements.js';
import { amountByCode } from './formulaVariables.js';
import { chargeCodeNames, chargeCodeTypes } from './chargeCodeService';
import { effectiveReferenceRow, makeXlsxSheets, referenceRows, referenceValues } from './ReferenceTables';
import { CONFIG_PAYMENT_MODES, DeMinimisLinkIcon, deMinimisLinks, frequencyOptions, migrateSchedule, readServiceConfiguration } from './serviceModules';
import { MASTERFILE_STORAGE_KEY, coversEmployee, employeeDirectory, refreshEmployeeDirectory } from './applicabilityScope';
import { deMinimisSplit, effectiveVersion } from './statutoryService';
import { deMinimisRules, DM_UNIT_PERCENT, semesterOf, seedVersion } from './statutorySchedules.js';
import { readRegisterRows } from './OperationalWorkspaces';
import { MWE_LOCALITY_ROWS, MWE_PLACE_FIELDS, mweChoices, mweLocalityChoices, mwePlaceName, mweRateOn, mweRegionHasClassification, withMwePlace } from './mweRates.js';
import { BrandRail, Topbar } from './AppChrome';
import { rejectUpload } from './uploadErrorLog.js';
import { ImportDialog } from './ImportDialog';
import { XLSX_MIME, readTable, toCsvText, messagesByRow, downloadErrorWorkbook, downloadTemplate as downloadExcelTemplate } from './importFlow.js';

const today = '2026-01-01';
// Date Created is the actual date the entry is made (local calendar date), not the demo default above.
const createdToday = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; };
const PERIODS = ['Every Payroll', 'First Half', 'Second Half'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Entry fields left optional, as agreed; everything else is starred.
const OPTIONAL_FIELDS = new Set(['interest', 'interestRate', 'end', 'endDate', 'periodEnd', 'holdDate', 'remarks', 'description', 'reference', 'accumulatedManual', 'accumulatedComputed', 'accumulated']);
// Principal, Number of Deductions, Terms and Date Granted may be left blank (11 Dec 2026).
// 11 Dec 2026: a loan's Principal and a deduction's Total Deductions are optional (the amount and Start/End Date carry the schedule).
const SECTION_OPTIONAL = { loans: ['payItem', 'loanSource', 'terms', 'dateGranted', 'principal'], deductions: ['principal', 'count', 'total', 'dateGranted'], basicPay: [] };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// Slide 5: Period Start and Period End are both required for Basic Pay.
const SECTION_REQUIRED = {};
// Start Year is picked from the years around today rather than typed.
const START_YEARS = Array.from({ length: 16 }, (_, index) => String(new Date().getFullYear() - 5 + index));
// A Fixed Earning whose Earning Configuration is set to Auto-compute may be left without an amount: payroll works it out.
const computesInPayroll = name => configured('earnings').some(item => item.name === name && item.autoCompute === 'Yes' && Boolean(item.computationBasis));
// The place on Basic Pay is shown for every employee (a % of Minimum Wage De Minimis threshold needs it) but required only of a Minimum Wage Earner.
const isRequired = (section, [key, , type], draft = {}) => !(section.key === 'basicPay' && MWE_PLACE_FIELDS.includes(key) && draft.mwe !== 'Yes') && !(section.key === 'earnings' && key === 'amount' && computesInPayroll(draft.name)) && type !== 'computed' && type !== 'status' && type !== 'heading' && key !== 'dateCreated' && (!OPTIONAL_FIELDS.has(key) || (SECTION_REQUIRED[section.key] || []).includes(key)) && !(SECTION_OPTIONAL[section.key] || []).includes(key);

/** Active records of a company configuration register, for the entry forms that pick from it. */
function configured(moduleKey) {
  try { return readServiceConfiguration(moduleKey).filter(item => (item.status || 'Active') === 'Active'); } catch { return []; }
}
const configuredNames = (moduleKey, fallback = []) => {
  const names = configured(moduleKey).map(item => item.name).filter(Boolean);
  return names.length ? names : fallback;
};

/** The MWE Management rows (Annex A) the Basic Pay place dropdowns and the minimum wage warning read. */
const mweRateRows = () => readRegisterRows('mweRates');
/** The MWE Locality reference table (Reference Tables › Generic) the Region, Locality, Locality Name and Classification dropdowns read. */
const mweLocalityRows = () => { const rows = referenceRows('mwe-localities'); return rows.length ? rows : MWE_LOCALITY_ROWS; };

const sectionDefinitions = [
  {
    key: 'basicPay', title: 'Basic Pay', upload: true,
    // The saved list shows every field the slide names; rates are computed from the Basic Pay Amount and never typed.
    columns: [['dateCreated', 'Date Created'], ['effectiveDate', 'Effectivity Date'], ['payType', 'Pay Type'], ['amount', 'Basic Pay Amount'], ['workDays', 'Work Days'], ['workDaysType', 'Work Days Type'], ['workHours', 'Work Hours per Day'],
      ['annualRate', 'Annual Rate'], ['monthlyRate', 'Monthly Rate'], ['hourlyRate', 'Hourly Rate'], ['dailyRate', 'Daily Rate'], ['minuteRate', 'Per Minute Rate'], ['mwe', 'MWE'], ['mweRegion', 'Region'], ['mweLocality', 'Locality'], ['mweLocalityName', 'Locality Name'], ['mweClassification', 'Classification'], ['mweSector', 'Sector'],
      ['startMonth', 'Start Month'], ['startYear', 'Start Year'], ['periodStart', 'Period Start'], ['periodEnd', 'Period End']],
    // In the order of the Basic Pay slide.
    fields: [
      ['dateCreated', 'Date Created', 'date'], ['effectiveDate', 'Effectivity Date', 'date'], ['payType', 'Pay Type', 'select', ['Hourly', 'Daily', 'Monthly']], ['amount', 'Basic Pay Amount', 'number'],
      ['workDays', 'Work Days', 'computed'], ['workDaysType', 'Work Days Type', 'computed'], ['workHours', 'Work Hours per Day', 'computed'],
      ['annualRate', 'Annual Rate', 'computed'], ['monthlyRate', 'Monthly Rate', 'computed'], ['dailyRate', 'Daily Rate', 'computed'], ['hourlyRate', 'Hourly Rate', 'computed'], ['minuteRate', 'Per Minute Rate', 'computed'],
      ['mwe', 'MWE', 'boolean'],
      // Annex A (D2. MWE 2026 Updated Table): an employee is placed by Region, Locality, Locality Name and Classification, each list narrowed by the choices above it.
      // Shown for every employee since 10 Dec 2026 (the De Minimis meal allowance threshold is a % of the place's minimum wage); required only when MWE is Yes.
      // Classification is asked only where the region's rates depend on it.
      ['mweRegion', 'Region', 'select', draft => mweLocalityChoices(mweLocalityRows(), 'mweRegion', draft)], ['mweLocality', 'Locality', 'select', draft => mweLocalityChoices(mweLocalityRows(), 'mweLocality', draft)],
      ['mweLocalityName', 'Locality Name', 'select', draft => mweLocalityChoices(mweLocalityRows(), 'mweLocalityName', draft)],
      ['mweClassification', 'Classification', 'select', draft => mweLocalityChoices(mweLocalityRows(), 'mweClassification', draft), draft => mweRegionHasClassification(mweLocalityRows(), draft.mweRegion)],
      ['mweSector', 'Sector', 'select', draft => mweChoices(mweRateRows(), 'mweSector', draft)],
      ['startMonth', 'Start Month', 'select', MONTH_NAMES], ['startYear', 'Start Year', 'select', START_YEARS], ['periodStart', 'Period Start', 'select', PERIODS], ['periodEnd', 'Period End', 'select', PERIODS],
    ],
    rows: [
      { dateCreated: '01/01/2026', effectiveDate: '01/01/2026', payType: 'Monthly', amount: '50000', workDays: '261', workDaysType: 'Per Year', workHours: '8', mwe: 'No', mweRegion: 'NCR', annualRate: '600000', monthlyRate: '50000', dailyRate: '2298.85' },
      { dateCreated: '01/01/2025', effectiveDate: '01/01/2025', payType: 'Daily', amount: '645', workDays: '313', workDaysType: 'Per Year', workHours: '8', mwe: 'Yes', mweRegion: 'NCR', annualRate: '201885', monthlyRate: '16823.75', dailyRate: '645' },
    ],
  },
  {
    key: 'allowances', title: 'Variable Allowances', upload: true,
    columns: [['dateCreated', 'Date Created'], ['name', 'Variable Allowance'], ['tag', 'Tag'], ['amount', 'Amount'], ['unitBasis', 'Unit Basis'], ['workDays', 'Work Days'], ['workDaysType', 'Work Days Type']],
    // Follows the approved Add Variable Allowance screen and Annex B: the Variable Allowance comes from the Variable Allowance reference table; Work Days and Work Days Type fill in (read-only), Work Hours per Day can be changed,
    // and the rates the amount works out to are shown as the entry is typed.
    fields: [['dateCreated', 'Date Created', 'date'], ['name', 'Variable Allowance', 'select', () => referenceValues('variable-allowances')], ['tag', 'Tag', 'select', ['Basic Pay', 'Earning']], ['amount', 'Amount', 'number'], ['unitBasis', 'Unit Basis', 'select', ['Monthly', 'Daily', 'Hourly']], ['workDays', 'Work Days', 'computed'], ['workDaysType', 'Work Days Type', 'computed'], ['workHours', 'Work Hours per Day', 'number'], ['annualRate', 'Annual Rate', 'rate'], ['monthlyRate', 'Monthly Rate', 'rate'], ['dailyRate', 'Daily Rate', 'rate'], ['hourlyRate', 'Hourly Rate', 'rate'], ['minuteRate', 'Per Minute Rate', 'rate'], ['effectiveDate', 'Effectivity Date', 'date'], ['startMonth', 'Start Month', 'select', MONTH_NAMES], ['startYear', 'Start Year', 'select', START_YEARS], ['periodStart', 'Period Start', 'select', ['Every Payroll', 'First Half', 'Second Half']], ['periodEnd', 'Period End', 'select', ['Every Payroll', 'First Half', 'Second Half']], ['endDate', 'End Date', 'date'], ['holdDate', 'Hold Date', 'date']],
    rows: [{ dateCreated: '01/01/2026', name: 'Transportation Allowance (per hour)', tag: 'Earning', amount: '35000', unitBasis: 'Monthly', workDays: '261', workDaysType: 'Work Days per Year' }, { dateCreated: '01/01/2026', name: 'Lecture Fee', tag: 'Earning', amount: '500', unitBasis: 'Daily', workDays: '313', workDaysType: 'Work Days per Year' }],
  },
  {
    key: 'earnings', title: 'Fixed Earnings', upload: true,
    columns: [['dateCreated', 'Date Created'], ['code', 'Earning Code'], ['name', 'Earning Name'], ['dmLink', 'DM Link'], ['paymentMode', 'Payment Mode'], ['frequency', 'Frequency'], ['currency', 'Currency'], ['amount', 'Earnings Amount'], ['type', 'Earning Type'], ['taxability', 'Taxability'], ['classification', 'Non-taxable Classification'], ['cappedEarning', 'Capped Earning?'], ['cappedAmount', 'Capped Amount'], ['nonTaxableAmount', 'Non-Taxable'], ['taxableAmount', 'Taxable'], ['deMinimisThreshold', 'De Minimis Threshold'], ['deMinimisBasis', 'Threshold Basis'], ['deMinimisUsed', 'Used Threshold'], ['deMinimisRemaining', 'Remaining Threshold'], ['source', 'Source']],
    // The earning is picked from Earning Configuration, so its code fills in; the frequency follows the payment mode.
    // Follows the approved Add Earnings screen. Picking the earning (Earning Code - Earning Name, searchable) fills in what applies to it
    // from Earning Configuration: taxability, classification, amount, frequency, dates and hold date. The code is kept with the entry.
    fields: [['dateCreated', 'Date Created', 'date'], ['name', 'Earning Name', 'earningpick'],
      // Payment Mode starts from the employee's masterfile and can be changed; Frequency is ticked from the periods that mode has.
      ['type', 'Earning Type', 'computed'], ['paymentMode', 'Payment Mode', 'select', CONFIG_PAYMENT_MODES], ['frequency', 'Frequency', 'frequencychecks', draft => frequencyOptions(draft.paymentMode)],
      // Currency follows the employee's Multi-Currency (Employee Record). With one currency it fills in; with more, the earning is
      // split by Percentage or Amount, with one input per currency.
      ['currency', 'Currency', 'computed', null, draft => !((draft.currencies || []).length > 1)], ['multiCurrencyHeading', 'Multi-currency Details', 'heading', null, draft => (draft.currencies || []).length > 1], ['splitBy', 'Split by', 'select', ['Percentage', 'Amount'], draft => (draft.currencies || []).length > 1],
      ['amount', 'Earning Amount', 'number', null, draft => !((draft.currencies || []).length > 1 && draft.splitBy === 'Amount')],
      ['currencySplit', 'Split per Currency', 'currencysplit', null, draft => (draft.currencies || []).length > 1], ['taxability', 'Taxability', 'computed'], ['grossUp', 'Gross up this earning?', 'computed', null, draft => draft.taxability === 'Taxable'], ['classification', 'Non-taxable Classification', 'computed', null, draft => draft.taxability === 'Non-taxable'],
      // De Minimis: the earning that takes the excess once the threshold is used up, as set in Earning Configuration.
      ['deMinimisAdjustment', 'Adjustment after Threshold', 'computed', null, draft => draft.classification === 'De Minimis'],
      // From the De Minimis Benefit in Earning Configuration; Used and Remaining appear once a payroll transaction has paid this earning.
      ['deMinimisThreshold', 'De Minimis Threshold', 'computed', null, draft => draft.classification === 'De Minimis'], ['deMinimisBasis', 'Threshold Basis', 'computed', null, draft => draft.classification === 'De Minimis'],
      ['deMinimisUsed', 'Used Threshold', 'computed', null, draft => draft.classification === 'De Minimis' && draft.deMinimisPaid], ['deMinimisRemaining', 'Remaining Threshold', 'computed', null, draft => draft.classification === 'De Minimis' && draft.deMinimisPaid], ['cappedEarning', 'Capped Earning?', 'computed'], ['cappedAmount', 'Capped Amount', 'number', null, draft => draft.cappedEarning === 'Yes'], ['effectiveDate', 'Effectivity Date', 'date'], ['start', 'Start', 'monthyear'], ['periodStart', 'Period Start', 'select', draft => frequencyOptions(draft.paymentMode)], ['end', 'End', 'monthyear'], ['periodEnd', 'Period End', 'select', draft => frequencyOptions(draft.paymentMode)], ['holdDate', 'Hold Date', 'date'], ['holdStatus', 'Effective Status', 'status', () => 'On hold: this earning will not be released until the Hold Date is removed. Once removed, it is paid again from that payroll on (the current one if it is still open); the held periods are not paid retroactively.', draft => Boolean(draft.holdDate)], ['remarks', 'Remarks', 'textarea']],
    rows: [
      { dateCreated: '01/01/2026', code: 'EXA-001', name: 'Salary', amount: '50000', frequency: 'Semi-monthly', taxability: 'Taxable', classification: 'Taxable' },
      { dateCreated: '01/01/2026', code: 'EXA-002', name: 'Lecture Fee', amount: '7500', frequency: 'One-time', taxability: 'Non-taxable', classification: 'Non-Taxable' },
      { dateCreated: '01/01/2026', code: 'EXA-003', name: 'Uniform and Clothing Allowance', amount: '3000', frequency: 'Monthly', taxability: 'Non-taxable', classification: 'De Minimis' },
      { dateCreated: '01/01/2026', code: 'EXA-004', name: 'Rice Subsidy', amount: '26000', frequency: 'Monthly', taxability: 'Non-taxable', classification: 'De Minimis' },
    ],
  },
  {
    key: 'bonuses', title: 'Fixed Bonuses', upload: true,
    columns: [['dateCreated', 'Date Created'], ['code', 'Bonus Code'], ['name', 'Bonus Name'], ['paymentMode', 'Payment Mode'], ['frequency', 'Frequency'], ['currency', 'Currency'], ['amount', 'Amount'], ['type', 'Bonus Type'], ['taxability', 'Taxability'], ['classification', 'Non-taxable Classification'], ['adjustmentAfterThreshold', 'Adjustment after Threshold'], ['cappedEarning', 'Capped Bonus?'], ['cappedAmount', 'Capped Amount'], ['nonTaxableAmount', 'Non-Taxable'], ['taxableAmount', 'Taxable'], ['remainingCeiling', 'Remaining Threshold']],
    // No Taxability: the remaining non-taxable ceiling is used first and only the excess is taxable.
    // Follows the approved Add Bonus screen: Name (Bonus Code - Bonus Name, searchable), Type, Taxability and Amount. Picking the bonus fills the
    // rest from Bonus Configuration; the release month, schedule and thresholds an entry also carries are kept with it and are not asked again.
    // The same fields as Fixed Earnings; picking the bonus fills Bonus Type, Payment Mode, Frequency, Taxability, Non-taxable Classification,
    // Adjustment after Threshold, Capped Bonus?, the dates and the Hold Date from Bonus Configuration. Multi-currency Details show when the
    // employee has more than one currency (Employee Record › Multi-Currency), as on Fixed Earnings.
    fields: [['dateCreated', 'Date Created', 'date'], ['name', 'Bonus Name', 'bonuspick'], ['type', 'Bonus Type', 'computed'], ['paymentMode', 'Payment Mode', 'select', CONFIG_PAYMENT_MODES], ['frequency', 'Frequency', 'frequencychecks', draft => frequencyOptions(draft.paymentMode)], ['currency', 'Currency', 'computed', null, draft => !((draft.currencies || []).length > 1)], ['multiCurrencyHeading', 'Multi-currency Details', 'heading', null, draft => (draft.currencies || []).length > 1], ['splitBy', 'Split by', 'select', ['Percentage', 'Amount'], draft => (draft.currencies || []).length > 1], ['amount', 'Bonus Amount', 'number', null, draft => !((draft.currencies || []).length > 1 && draft.splitBy === 'Amount')], ['currencySplit', 'Split per Currency', 'currencysplit', null, draft => (draft.currencies || []).length > 1], ['taxability', 'Taxability', 'computed'], ['classification', 'Non-taxable Classification', 'computed', null, draft => draft.taxability === 'Non-taxable'], ['adjustmentAfterThreshold', 'Adjustment after Threshold', 'computed', null, draft => draft.taxability === 'Non-taxable'], ['cappedEarning', 'Capped Bonus?', 'computed'], ['cappedAmount', 'Capped Amount', 'number', null, draft => draft.cappedEarning === 'Yes'], ['effectiveDate', 'Effectivity Date', 'date'], ['start', 'Start', 'monthyear'], ['periodStart', 'Period Start', 'select', draft => frequencyOptions(draft.paymentMode)], ['end', 'End', 'monthyear'], ['periodEnd', 'Period End', 'select', draft => frequencyOptions(draft.paymentMode)], ['holdDate', 'Hold Date', 'date'], ['holdStatus', 'Effective Status', 'status', () => 'On hold: this bonus will not be released until the Hold Date is removed. Once removed, it is paid again from that payroll on (the current one if it is still open); the held periods are not paid retroactively.', draft => Boolean(draft.holdDate)], ['remarks', 'Remarks', 'textarea']],
    rows: [{ name: '13th Month Pay', type: '13th Month Pay', amount: '50000' }, { name: 'Performance Bonus', type: 'Performance Bonus', amount: '10000' }],
  },
  {
    key: 'statutory', title: 'Statutory Deductions and Shares', upload: true,
    columns: [['statutoryCode', 'Statutory Code'], ['frequency', 'Frequency'], ['effectiveDate', 'Effective Date'], ['employee', 'Employee Share'], ['employer', 'Employer Share']],
    fields: [['statutoryCode', 'Statutory Code', 'select', () => referenceValues('statutory-name', 'code')], ['frequency', 'Payment Frequency', 'select', ['Every Payroll', 'First Half', 'Second Half', 'Monthly']], ['effectiveDate', 'Effectivity Date', 'date'], ['startDate', 'Start Date', 'date'], ['endDate', 'End Date', 'date'], ['periodStart', 'Period Start', 'select', ['Every Payroll', 'First Half', 'Second Half']], ['periodEnd', 'Period End', 'select', ['Every Payroll', 'First Half', 'Second Half']], ['employee', 'Employee Contribution', 'number'], ['employer', 'Employer Contribution', 'number'], ['holdDate', 'Hold Date', 'date'], ['remarks', 'Remarks', 'textarea']],
    rows: [{ statutoryCode: 'SSS', frequency: 'Second Half', effectiveDate: '04/30/2026', employee: '2250', employer: '4950' }],
  },
  {
    key: 'deductions', title: 'Fixed Deductions', upload: false,
    columns: [['dateCreated', 'Date Created'], ['code', 'Deduction Code'], ['name', 'Deduction Name'], ['type', 'Deduction Type'], ['paymentMode', 'Payment Mode'], ['frequency', 'Frequency'], ['currency', 'Currency'], ['amount', 'Amount of Deduction'], ['principal', 'Principal Amount'], ['total', 'Total Deductions'], ['count', 'Number of Deductions'], ['balance', 'Total Balance'], ['startDate', 'Start'], ['endDate', 'End Date'], ['scheduledDeduction', 'Scheduled This Payroll'], ['deductionStatus', 'Status']],
    // 11 Dec 2026: Date Created on top; Deduction Name is Deduction Code - Deduction Name, searchable, from Deduction Configuration, and fills
    // Deduction Type; the amounts come before the dates. With a Principal Amount, Total Deductions and the Number of Deductions fill in
    // (both can still be changed); Accumulated Payment (Computed) is what payroll has collected. Start is a month, as on Fixed Earnings.
    fields: [['dateCreated', 'Date Created', 'date'], ['name', 'Deduction Name', 'deductionpick'], ['type', 'Deduction Type', 'computed'],
      ['paymentMode', 'Payment Mode', 'select', CONFIG_PAYMENT_MODES], ['frequency', 'Frequency', 'frequencychecks', draft => frequencyOptions(draft.paymentMode)], ['currency', 'Currency', 'computed', null, draft => !((draft.currencies || []).length > 1)], ['multiCurrencyHeading', 'Multi-currency Details', 'heading', null, draft => (draft.currencies || []).length > 1], ['splitBy', 'Split by', 'select', ['Percentage', 'Amount'], draft => (draft.currencies || []).length > 1],
      ['amount', 'Amount of Deduction', 'number', null, draft => !((draft.currencies || []).length > 1 && draft.splitBy === 'Amount')], ['currencySplit', 'Split per Currency', 'currencysplit', null, draft => (draft.currencies || []).length > 1],
      ['principal', 'Principal Amount', 'number'], ['interestRate', 'Interest Rate (% per annum)', 'number'], ['total', 'Total Deductions', 'number'], ['count', 'Number of Deductions', 'number'],
      ['accumulatedManual', 'Accumulated Payment (Manual)', 'number'], ['accumulated', 'Accumulated Payment (Computed)', 'computed'], ['balance', 'Total Balance', 'computed'],
      ['effectiveDate', 'Effectivity Date', 'date'], ['startDate', 'Start', 'monthyear'], ['endDate', 'End Date', 'date'], ['dateGranted', 'Date Granted', 'date'],
      ['periodStart', 'Period Start', 'select', draft => frequencyOptions(draft.paymentMode)], ['periodEnd', 'Period End', 'select', draft => frequencyOptions(draft.paymentMode)], ['holdDate', 'Hold Date', 'date'], ['remarks', 'Remarks', 'textarea']],
    rows: [{ dateCreated: '01/01/2026', name: 'Cooperative Dues', amount: '500', startDate: '01/01/2026', endDate: '12/31/2026', count: '24', total: '12000', accumulated: '3000', balance: '9000' }],
  },
  {
    key: 'loans', title: 'Loans', upload: true,
    columns: [['dateCreated', 'Date Created'], ['code', 'Loan Code'], ['payItem', 'Loan Name'], ['reference', 'Reference Number'], ['paymentMode', 'Payment Mode'], ['frequency', 'Frequency'], ['currency', 'Currency'], ['amount', 'Amortization Amount'], ['totalLoan', 'Total Loan'], ['balance', 'Total Balance'], ['startDate', 'Start'], ['endDate', 'End Date'], ['scheduledDeduction', 'Scheduled This Payroll'], ['loanStatus', 'Loan Status']],
    // 11 Dec 2026: Date Created on top; Loan Name (was Loan Reference) is Loan Code - Loan Name, searchable, from Company Loan or
    // Government Loan Configuration; Reference Number follows it; the amounts come before the dates; no Description; Effectivity
    // Date added and Start is a month, as on Fixed Earnings. Interest = Principal x rate x Terms / 12 (Terms in months).
    fields: [['dateCreated', 'Date Created', 'date'], ['loanSource', 'Loan Source', 'select', ['Company Loan', 'Government Loan']], ['payItem', 'Loan Name', 'loanpick', draft => (draft.loanSource === 'Government Loan' ? configuredNames('governmentLoans', ['SSS Salary Loan', 'HDMF Multi-Purpose Loan']) : configuredNames('loans', referenceValues('loan-types')))], ['reference', 'Reference Number'],
      ['paymentMode', 'Payment Mode', 'select', CONFIG_PAYMENT_MODES], ['frequency', 'Frequency', 'frequencychecks', draft => frequencyOptions(draft.paymentMode)], ['currency', 'Currency', 'computed', null, draft => !((draft.currencies || []).length > 1)], ['multiCurrencyHeading', 'Multi-currency Details', 'heading', null, draft => (draft.currencies || []).length > 1], ['splitBy', 'Split by', 'select', ['Percentage', 'Amount'], draft => (draft.currencies || []).length > 1],
      ['amount', 'Amortization Amount', 'number', null, draft => !((draft.currencies || []).length > 1 && draft.splitBy === 'Amount')], ['currencySplit', 'Split per Currency', 'currencysplit', null, draft => (draft.currencies || []).length > 1],
      ['principal', 'Principal Amount', 'number'], ['interestRate', 'Interest Rate (% per annum)', 'number'], ['interest', 'Interest Amount', 'computed'], ['terms', 'Terms', 'number'], ['totalLoan', 'Total Loan', 'computed'],
      ['accumulatedManual', 'Accumulated Payment (Manual)', 'number'], ['accumulatedComputed', 'Accumulated Payment (Computed)', 'computed'], ['balance', 'Total Balance', 'computed'],
      // 14 Dec 2026 (client): Date Granted beside Effectivity Date, then Start beside End Date.
      ['effectiveDate', 'Effectivity Date', 'date'], ['dateGranted', 'Date Granted', 'date'], ['startDate', 'Start', 'monthyear'], ['endDate', 'End Date', 'date'],
      ['periodStart', 'Period Start', 'select', draft => frequencyOptions(draft.paymentMode)], ['periodEnd', 'Period End', 'select', draft => frequencyOptions(draft.paymentMode)], ['holdDate', 'Hold Date', 'date'], ['remarks', 'Remarks', 'textarea']],
    rows: [{ dateCreated: '01/01/2026', loanSource: 'Government Loan', payItem: 'SSS Salary Loan', terms: '12', frequency: 'Monthly', amount: '2500', startDate: '01/01/2026', endDate: '12/31/2026', principal: '30000', interest: '1500', accumulatedComputed: '17500', accumulatedManual: '0' }, { dateCreated: '01/01/2026', loanSource: 'Company Loan', payItem: 'Company Salary Loan', terms: '6', frequency: 'Monthly', amount: '1000', startDate: '01/01/2026', endDate: '06/30/2026', principal: '9500', interest: '500', accumulatedComputed: '9400', accumulatedManual: '0' }],
  },
  {
    key: 'costAllocation', title: 'Cost Allocation', upload: true,
    columns: [['type', 'Cost Allocation Type'], ['name', 'Cost Allocation Name'], ['percentage', 'Cost Allocation Percentage']],
    // Follows the approved Add Cost Allocation screen: the type, the name typed in, and a read-only percentage. A new entry takes the share of
    // 100% that the employee's other allocations leave over (so it shows 0 once they total 100%).
    fields: [['type', 'Cost Allocation Type', 'select', chargeCodeTypes], ['name', 'Cost Allocation Name'], ['percentage', 'Cost Allocation Percentage', 'percent']],
    rows: [{ type: 'Department', name: 'Marketing', percentage: '35' }, { type: 'Job Title', name: 'Payroll Specialist', percentage: '20' }, { type: 'Site', name: 'Makati', percentage: '45' }],
  },
  {
    key: 'hdmf', title: 'HDMF Contribution', upload: true,
    columns: [['effectiveDate', 'Effectivity Date'], ['holdDate', 'Hold Date'], ['employee', 'Employee Contribution'], ['employer', 'Employer Contribution']],
    fields: [['effectiveDate', 'Effectivity Date', 'date'], ['holdDate', 'Hold Date', 'date'], ['employee', 'Employee Contribution Amount', 'number'], ['employer', 'Employer Contribution Amount', 'number']],
    rows: [{ effectiveDate: '01/01/2026', holdDate: '01/01/2026', employee: '240', employer: '480' }],
  },
  {
    key: 'ytd', title: 'Payroll Records (YTD)', upload: true,
    columns: [['year', 'Year'], ['grossPay', 'Gross Pay'], ['taxableIncome', 'Taxable Income'], ['taxWithheld', 'Tax Withheld'], ['netPay', 'Net Pay']],
    fields: [['year', 'Year', 'number'], ['grossPay', 'Gross Pay', 'number'], ['basicPay', 'Basic Pay', 'number'], ['taxableIncome', 'Taxable Income', 'number'], ['taxableBonus', 'Taxable Bonus', 'number'], ['nonTaxableBonus', 'Non-Taxable Bonus', 'number'], ['deMinimis', 'De Minimis', 'number'], ['otherTaxable', 'Other Taxable Earnings', 'number'], ['otherNonTaxable', 'Other Non-Taxable Earnings', 'number'], ['statutoryEmployee', 'Employee Statutory Contributions', 'number'], ['companyDeductions', 'Company Deductions', 'number'], ['loanPayments', 'Loan Payments', 'number'], ['taxWithheld', 'Tax Withheld', 'number'], ['netPay', 'Net Pay', 'number']],
    rows: [{ year: '2025', grossPay: '685000', taxableIncome: '612000', taxWithheld: '58500', netPay: '564400' }],
  },
  {
    key: 'previousEmployer', title: 'Previous Employer Data', upload: true,
    columns: [['employerName', 'Employer Name'], ['employerAddress', 'Employer Address'], ['tin', 'Taxpayer Identification No.'], ['startDate', 'Employment Start Date'], ['endDate', 'Employment End Date']],
    // Annex B order (client script 086): employer, address, TIN, employment dates, tax type, Is Minimum Wage, the non-taxable amounts, the taxable amounts, Gross Taxable Income (worked out), Insurance Premium and Tax Withheld. The other details follow.
    fields: [['employerName', 'Employer Name'], ['employerAddress', 'Employer Address'], ['tin', 'Taxpayer Identification No.'], ['startDate', 'Employment Start Date', 'date'], ['endDate', 'Employment End Date', 'date'], ['taxType', 'Tax Type', 'select', ['Normal', 'Minimum Wage']], ['minimumWage', 'Is Minimum Wage', 'boolean'], ['nonTaxableBonus', 'Non-Taxable Bonus', 'number'], ['deMinimis', 'De Minimis', 'number'], ['allowableDeductions', 'Allowable Deductions', 'number'], ['otherNonTaxable', 'Other Non-Taxable Income', 'number'], ['basicPay', 'Basic Pay', 'number'], ['taxableBonus', 'Taxable Bonus', 'number'], ['otherTaxable', 'Other Taxable Income', 'number'], ['grossTaxable', 'Gross Taxable Income', 'computed'], ['insurancePremium', 'Insurance Premium', 'number'], ['taxWithheld', 'Tax Withheld', 'number'], ['hasPreviousBalance', 'Has Previous Employer Balance', 'boolean'], ['employmentYear', 'Employment Year', 'number'], ['supervisor', 'Supervisor Name'], ['contact', 'Employer Contact Details'], ['position', 'Position'], ['workDescription', 'Work Description', 'textarea'], ['reasonForLeaving', 'Reason for Leaving'], ['lastSalary', 'Last Salary', 'number']],
    rows: [{ employerName: 'ABC Company', employerAddress: 'Manila, Philippines', tin: '123456789012', startDate: '01/01/2019', endDate: '12/31/2024', taxType: 'Normal', minimumWage: 'No' }],
  },
  {
    key: 'previousPayroll', title: 'Previous Payroll Data', upload: true,
    columns: [['taxType', 'Tax Type'], ['minimumWage', 'Is Minimum Wage'], ['nonTaxableBonus', 'Non-Taxable Bonus'], ['deMinimis', 'De Minimis'], ['allowableDeductions', 'Allowable Deductions']],
    fields: [['taxType', 'Tax Type', 'select', ['Normal', 'Minimum Wage']], ['minimumWage', 'Is Minimum Wage', 'boolean'], ['nonTaxableBonus', 'Non-Taxable Bonus', 'number'], ['deMinimis', 'De Minimis', 'number'], ['allowableDeductions', 'Allowable Deductions', 'number'], ['otherNonTaxable', 'Other Non-Taxable Income', 'number'], ['basicPay', 'Basic Pay', 'number'], ['taxableBonus', 'Taxable Bonus', 'number'], ['otherTaxable', 'Other Taxable Income', 'number'], ['grossTaxable', 'Gross Taxable Income', 'computed'], ['insurancePremium', 'Insurance Premium', 'number'], ['taxWithheld', 'Tax Withheld', 'number']],
    rows: [{ taxType: 'Normal', minimumWage: 'Yes', nonTaxableBonus: '90000', deMinimis: '18000', allowableDeductions: '25000', basicPay: '450000', taxableBonus: '35000', taxWithheld: '49000' }],
  },
  {
    key: 'payrollEntry', title: 'Payroll Entry Related Information', upload: true,
    columns: [['companyCode', 'Company Code'], ['subAccount', 'Local sub-account'], ['project', 'Business / Activity'], ['costLevel', 'Cost Level'], ['intercompany', 'Intercompany']],
    fields: [['companyCode', 'Company Code'], ['subAccount', 'Local sub-account'], ['costLevel', 'Cost Level', 'select', ['Company', 'Department', 'Project']], ['intercompany', 'Intercompany'], ['project', 'Project', 'select', ['Payroll Operations', 'Client Services']], ['statutoryCode', 'Statutory Code'], ['reserved', 'Reserved', 'boolean'], ['management', 'Management', 'select', ['Operations', 'Corporate']], ['costAllocation', 'Cost allocation', 'select', ['Default allocation', 'Custom allocation']]],
    rows: [{ companyCode: 'COMP00123', subAccount: 'Payroll Services', project: 'Payroll Operations', costLevel: 'Company', intercompany: 'No', statutoryCode: 'STAT-001', reserved: 'No' }],
  },
  {
    key: 'bankInformation', title: 'Bank Information', upload: true,
    columns: [['bank', 'Bank Name'], ['accountNumber', 'Account Number'], ['accountType', 'Account Type'], ['companyCode', 'Company Code'], ['defaultBank', 'Default']],
    fields: [['bankReference', 'Bank Reference Code'], ['bank', 'Bank Name', 'select', () => referenceValues('banks')], ['accountNumber', 'Account Number'], ['branchName', 'Branch Name'], ['branchLocation', 'Branch Location'], ['accountType', 'Account Type', 'select', ['Savings', 'Checking', 'Payroll']], ['rate', 'Bank Rate', 'number'], ['companyCode', 'Bank Company Code'], ['swiftCode', 'Swift Code'], ['defaultBank', 'Set as Default Bank', 'boolean']],
    rows: [{ bankReference: 'BNK-001', bank: 'BDO Unibank', accountNumber: '0000000000', accountType: 'Payroll', companyCode: 'ABC-PAY', defaultBank: 'Yes' }],
  },
  {
    key: 'allotment', title: 'Allotment Information', upload: true,
    columns: [['name', 'Allottee Name'], ['relationship', 'Relationship to Allottee'], ['percentage', 'Percentage of Net Pay'], ['amount', 'Specified Amount'], ['bank', 'Bank Name']],
    fields: [['name', 'Allottee Name'], ['relationship', 'Relationship to the Allottee', 'select', () => referenceValues('relationships')], ['amount', 'Disbursement Amount', 'number'], ['percentage', 'Percentage of Net Pay', 'number'], ['bank', 'Bank Name', 'select', () => referenceValues('banks')], ['accountNumber', 'Account Number'], ['branchName', 'Branch Name'], ['branchLocation', 'Branch Location'], ['accountType', 'Account Type', 'select', ['Savings', 'Checking']], ['swiftCode', 'Swift Code'], ['defaultBank', 'Set as default bank', 'boolean']],
    rows: [{ name: 'Jane Doe', relationship: 'Spouse', percentage: '5', amount: '0', bank: 'BDO Unibank', accountNumber: '0000000000' }],
  },
];

/** The Masterfile lists the same people payroll pays: one roster (employeeRoster.js), keyed by employee code. */
const employees = employeeRoster.map(person => {
  const parts = String(person.name || '').trim().split(/\s+/);
  return {
    id: person.code, employeeCode: person.code, firstName: parts[0] || '', middleName: parts.slice(1, -1).join(' '), lastName: parts.length > 1 ? parts[parts.length - 1] : '', name: person.name,
    role: person.position, status: 'Full-time', origin: 'Philippines', hireDate: person.dateHired, location: person.site, initials: person.initials,
  };
});

function formatCell(key, value) {
  if (['scheduledDeduction', 'nonTaxableAmount', 'taxableAmount', 'remainingCeiling'].includes(key)) return value === '' || value === undefined || value === null ? '—' : `₱ ${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
  if (key === 'minuteRate') { const places = readPayrollRounding().basicPay; return `₱ ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: places, maximumFractionDigits: places })}`; }
  if (['amount', 'total', 'totalLoan', 'balance', 'principal', 'grossPay', 'taxableIncome', 'taxWithheld', 'netPay', 'employee', 'employer', 'basicPay', 'taxableBonus', 'nonTaxableBonus', 'deMinimis', 'allowableDeductions', 'annualRate', 'monthlyRate', 'dailyRate', 'hourlyRate', 'minuteRate'].includes(key)) return `₱ ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
  if (key === 'percentage') return `${value}%`;
  if (['start', 'end'].includes(key) && /^\d{4}-\d{2}/.test(String(value || ''))) return `${MONTH_NAMES[Number(String(value).slice(5, 7)) - 1]} ${String(value).slice(0, 4)}`;
  if (key === 'cappedAmount') return Number(value) > 0 ? `₱ ${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2 })}` : '—';
  // Date inputs store ISO dates; show them like the rest of the table (MM/DD/YYYY).
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) { const [year, month, day] = value.split('-'); return `${month}/${day}/${year}`; }
  return value || '—';
}

function download(filename, content, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click(); window.setTimeout(() => URL.revokeObjectURL(url), 0);
}


function EmployeeSidebar({ onBack, module, setModule, closeDetail }) {
  return <aside className="company-sidebar employee-sidebar"><button className="back-link" onClick={onBack}>← Back to Core</button><h2>Employee<br />Masterfile</h2><nav><button className={`side-link ${module === 'employees' ? 'selected' : ''}`} onClick={() => { setModule('employees'); closeDetail(); }}><UserCircle weight={module === 'employees' ? 'fill' : 'regular'} /> Employee Information</button><button className={`side-link ${module === 'accounts' ? 'selected' : ''}`} onClick={() => setModule('accounts')}><IdentificationCard weight={module === 'accounts' ? 'fill' : 'regular'} /> Account Settings Information</button><button className={`side-link ${module === 'configuration' ? 'selected' : ''}`} onClick={() => setModule('configuration')}><SlidersHorizontal weight={module === 'configuration' ? 'fill' : 'regular'} /> Masterfile Configuration</button></nav></aside>;
}

/**
 * The earning to assign, picked from the company's Active Earning Configuration and shown as "Earning Code - Earning Name".
 * The list narrows as the user types a code or a name.
 */
function EarningPicker({ value, onChange, required, moduleKey = 'earnings', noun = 'earning', allowed = null }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  // `allowed` narrows the list (a loan to the loans that cover the employee); a name with no setup is listed on its own.
  const setups = configured(moduleKey).filter(item => item.name);
  const items = allowed ? allowed.map(name => setups.find(item => item.name === name) || { code: '', name }) : setups;
  const labelOf = item => (item.code ? `${item.code} - ${item.name}` : item.name);
  const current = items.find(item => item.name === value);
  const matches = items.filter(item => labelOf(item).toLowerCase().includes(query.trim().toLowerCase())).slice(0, 50);
  return <div className="search-select">
    <input type="text" role="combobox" aria-expanded={open} aria-label={`${noun[0].toUpperCase()}${noun.slice(1)} Code - ${noun[0].toUpperCase()}${noun.slice(1)} Name`} autoComplete="off" required={required}
      value={open ? query : (current ? labelOf(current) : value || '')} placeholder={items.length ? `Search ${noun} code or name` : `No active ${noun}s`}
      onChange={event => { setQuery(event.target.value); setOpen(true); }} onFocus={() => { setQuery(''); setOpen(true); }} onBlur={() => setOpen(false)} />
    {open && <ul className="name-search-list" role="listbox">
      {matches.map(item => <li key={item.code || item.name} role="option" aria-selected={item.name === value} onMouseDown={event => { event.preventDefault(); onChange(item.name); setOpen(false); }}>{labelOf(item)}</li>)}
      {!matches.length && <li className="empty">{query.trim() ? `No ${noun} matches “${query.trim()}”.` : `No active ${noun}s.`}</li>}
    </ul>}
  </div>;
}

/** What Earning Configuration already knows about an earning, for the entry that picks it. */
function earningDefaults(name) {
  const item = configured('earnings').find(entry => entry.name === name);
  if (!item) return {};
  const classification = ['Regular Earning', 'Retirement', 'Fringe Benefit', 'Receivable', 'De Minimis', 'Other Non-taxable'].includes(item.classification) ? item.classification : (item.taxability === 'Non-taxable' ? 'Other Non-taxable' : 'Regular Earning');
  const fill = { type: item.type, grossUp: item.grossUp, taxability: item.taxability, classification: item.taxability === 'Non-taxable' ? classification : '', deMinimisBenefit: classification === 'De Minimis' ? item.deMinimisBenefit : '', deMinimisAdjustment: classification === 'De Minimis' ? item.deMinimisAdjustment : '', effectiveDate: item.effectivityDate, start: item.startDate, periodStart: item.periodStart, periodEnd: item.periodEnd, holdDate: item.holdDate };
  if (Number(item.defaultAmount) > 0) fill.amount = item.defaultAmount;
  return Object.fromEntries(Object.entries(fill).filter(([, entry]) => entry !== undefined && entry !== ''));
}

/** A non-taxable bonus falls under the 13th Month Pay and Other Benefits exclusion (the Bonus Threshold); a taxable one has no classification. */
const bonusClassification = item => (item?.taxability === 'Non-taxable' ? '13th Month Pay and Other Benefits' : '');

/** What Bonus Configuration already knows about a bonus, for the entry that picks it. */
function bonusDefaults(name) {
  const item = configured('bonuses').find(entry => entry.name === name);
  if (!item) return {};
  const fill = { type: item.type, taxability: item.taxability, classification: bonusClassification(item), adjustmentAfterThreshold: item.taxability === 'Non-taxable' ? item.adjustmentAfterThreshold : '', annualThreshold: item.threshold, cappedEarning: item.cappedEarning, paymentMode: item.paymentMode, frequency: item.frequency, effectiveDate: item.effectivityDate, start: item.startDate, periodStart: item.periodStart, periodEnd: item.periodEnd, holdDate: item.holdDate };
  if (Number(item.amount) > 0) fill.amount = item.amount;
  return Object.fromEntries(Object.entries(fill).filter(([, entry]) => entry !== undefined && entry !== ''));
}

/** One Month Year dropdown ("January 2026"). The record keeps the first day (Start) or the last day (End) of the month. */
function MonthYearField({ fieldKey, label, value, onChange, required, notBefore = '' }) {
  const iso = toIsoDate(value);
  const current = iso ? iso.slice(0, 7) : '';
  const months = START_YEARS.flatMap(year => MONTH_NAMES.map((name, index) => ({ key: `${year}-${String(index + 1).padStart(2, '0')}`, text: `${name} ${year}` })));
  if (current && !months.some(item => item.key === current)) months.push({ key: current, text: `${MONTH_NAMES[Number(current.slice(5, 7)) - 1]} ${current.slice(0, 4)}` });
  const pick = chosen => {
    if (!chosen) return onChange('');
    const [y, m] = chosen.split('-').map(Number);
    onChange(fieldKey === 'end' ? `${chosen}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` : `${chosen}-01`);
  };
  return <><select aria-label={label} value={current} required={required} onChange={e => pick(e.target.value)}><option value="">Select month and year</option>{months.map(item => <option key={item.key} value={item.key} disabled={Boolean(notBefore) && item.key < notBefore.slice(0, 7)}>{item.text}</option>)}</select>{fieldKey === 'end' && current && <small className="field-hint">Earning is until {months.find(item => item.key === current)?.text}</small>}</>;
}

function InputField({ field, value, onChange, draft = {}, required = true }) {
  const [key, label, type = 'text', options = []] = field;
  // A section heading inside the form (its text is the label); no input.
  if (type === 'heading') return null;
  if (type === 'earningpick') return <EarningPicker value={value} onChange={onChange} required={required} />;
  if (type === 'bonuspick') return <EarningPicker value={value} onChange={onChange} required={required} moduleKey="bonuses" noun="bonus" />;
  // Fixed Deductions and Loans pick Code - Name from their configuration, searchable (11 Dec 2026).
  if (type === 'deductionpick') return <EarningPicker value={value} onChange={onChange} required={required} moduleKey="deductions" noun="deduction" />;
  // Options may be a function so a field can be sourced from another module's
  // register (cost allocation reads the company charge codes, for example).
  const sourced = (typeof options === 'function' ? options(draft) : options) || [];
  if (type === 'loanpick') return <EarningPicker value={value} onChange={onChange} required={required} moduleKey={draft.loanSource === 'Government Loan' ? 'governmentLoans' : 'loans'} noun="loan" allowed={sourced} />;
  // Keep a stored value selectable even if the reference row was retired or the
  // record came from an upload, so editing a row never silently clears it.
  const choices = value && !sourced.includes(value) ? [...sourced, value] : sourced;
  // A read-only note, like Effective Status in Earning Configuration; the text is worked out from the entry.
  if (type === 'status') return <div className="locked-value">{options(draft)}</div>;
  // Frequency checkboxes: the named periods (First Half, Second Half, ...) can be ticked together. While any is ticked, Every Payroll is unticked
  // and cannot be selected; unticking them all goes back to Every Payroll.
  if (type === 'frequencychecks') {
    const picked = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
    const single = sourced.length === 1;
    const namedPicked = picked.filter(entry => entry !== 'Every Payroll');
    const toggle = item => {
      if (item === 'Every Payroll') return onChange('Every Payroll');
      const next = namedPicked.includes(item) ? namedPicked.filter(entry => entry !== item) : [...namedPicked, item];
      onChange(next.length ? sourced.filter(entry => next.includes(entry)).join(', ') : sourced[0]);
    };
    return <div className="radio-group frequency-checks" role="group" aria-label={label}>{sourced.map(item => <label key={item}><input type="checkbox" checked={single || (item === 'Every Payroll' ? !namedPicked.length : namedPicked.includes(item))} disabled={single || (item === 'Every Payroll' && namedPicked.length > 0)} onChange={() => toggle(item)} /> {item}</label>)}</div>;
  }
  // One input per currency of the employee's Multi-Currency: a percentage of the Earning Amount, or an amount in that currency.
  if (type === 'currencysplit') {
    const split = value && typeof value === 'object' ? value : {};
    const percent = draft.splitBy !== 'Amount';
    const total = (draft.currencies || []).reduce((sum, item) => sum + Number(split[item] || 0), 0);
    return <div className="currency-split">
      {(draft.currencies || []).map(item => <div key={item} className="currency-split-row"><span>{item}</span><div className="currency-split-input">{!percent && <em>{currencySymbol(item)}</em>}<input type="number" min="0" step="any" required value={split[item] ?? ''} placeholder={percent ? '0' : '0.00'} aria-label={`${item} ${percent ? 'percentage' : 'amount'}`} onChange={event => onChange({ ...split, [item]: event.target.value })} />{percent && <em>%</em>}</div></div>)}
      {percent && <small className={`field-hint ${Math.round(total * 100) / 100 === 100 ? '' : 'currency-split-off'}`}>Total {Math.round(total * 100) / 100}% of 100%</small>}
    </div>;
  }
  if (type === 'computed') return <input value={value ?? ''} readOnly aria-label={`${label} (computed)`} />;
  if (type === 'rate') return <input className="rate-box" value={value ?? 0} readOnly aria-label={`${label} (computed)`} />;
  if (type === 'percent') return <div className="percent-field"><input value={value ?? 0} readOnly aria-label={`${label} (computed)`} /><span>%</span></div>;
  if (type === 'select') return <select value={value ?? ''} onChange={e => onChange(e.target.value)} required={required}><option value="">{choices.length ? 'Please select' : 'No active reference values'}</option>{choices.map(item => <option key={item}>{item}</option>)}</select>;
  if (type === 'boolean') return <div className="radio-group">{['Yes', 'No'].map(item => <label key={item}><input type="radio" name={key} checked={(value || 'No') === item} onChange={() => onChange(item)} /> {item}</label>)}</div>;
  // Date Created is stamped with today's date when the entry is made and never edited.
  if (key === 'dateCreated') return <DateInput value={toIsoDate(value)} disabled aria-label={`${label} (auto-populated)`} onChange={() => {}} />;
  // Dates read and type as mm/dd/yyyy whatever the browser's locale; the record keeps the ISO date.
  if (type === 'date') return <DateInput value={toIsoDate(value)} aria-label={label} onChange={onChange} />;
  // Start and End are a month and a year; the record keeps the first day (Start) or the last day (End) of that month.
  if (type === 'monthyear') return <MonthYearField fieldKey={key} label={label} value={value} onChange={onChange} required={required} notBefore={key === 'end' ? toIsoDate(draft.start) : ''} />;
  // Remarks: up to 250 characters (agreed 25 Nov 2026).
  if (type === 'textarea') return <><textarea maxLength={REMARKS_MAX} value={value ?? ''} onChange={e => onChange(e.target.value.slice(0, REMARKS_MAX))} placeholder="Enter remarks" /><small className="field-hint">{String(value ?? '').length} / {REMARKS_MAX} characters</small></>;
  // Basic Pay Amount takes only as many decimals as Core > Services Information > Payroll > Rounding Off sets for Basic Pay (like the rates it drives).
  if (key === 'amount' && 'payType' in draft) {
    const places = readPayrollRounding().basicPay;
    const limit = text => { const [whole, decimals] = String(text).split('.'); return decimals === undefined ? text : places === 0 ? whole : `${whole}.${decimals.slice(0, places)}`; };
    return <input type="number" min="0" step={places ? (1 / 10 ** places).toFixed(places) : '1'} value={value ?? ''} onChange={e => onChange(limit(e.target.value))} placeholder={(0).toFixed(places)} required={required} />;
  }
  // Accumulated Payment (Manual) takes as many decimals as Rounding Off sets for Loans or Deductions (11 Dec 2026).
  if (key === 'accumulatedManual') {
    const places = readPayrollRounding()['loanSource' in draft || 'payItem' in draft ? 'loans' : 'deductions'];
    const limit = text => { const [whole, decimals] = String(text).split('.'); return decimals === undefined ? text : places === 0 ? whole : `${whole}.${decimals.slice(0, places)}`; };
    return <input type="number" min="0" step={places ? (1 / 10 ** places).toFixed(places) : '1'} value={value ?? ''} onChange={e => onChange(limit(e.target.value))} placeholder={(0).toFixed(places)} required={required} />;
  }
  return <input type={type} min={type === 'number' ? '0' : undefined} step={type === 'number' ? 'any' : undefined} value={value ?? ''} onChange={e => onChange(e.target.value)} placeholder={type === 'number' ? '0.00' : `Input ${label.toLowerCase()}`} required={required} />;
}

/** Employee payroll records mix MM/DD/YYYY seed values with ISO date inputs. */
function toIsoDate(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parts = text.split(/[/-]/);
  if (parts.length === 3 && parts[2].length === 4) return `${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
  return '';
}

/** Whole months from the Start month to the End Date's month, both counted; 0 when either is blank. */
function monthsFromStartToEnd(draft) {
  const from = toIsoDate(draft.startDate); const to = toIsoDate(draft.endDate);
  if (!from || !to) return 0;
  const [fy, fm] = from.split('-').map(Number); const [ty, tm] = to.split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) + 1);
}

function normalizePayrollRecord(section, input, personId = '', current = true) {
  let draft = ['earnings', 'bonuses', 'deductions', 'loans'].includes(section.key) ? migrateSchedule(input) : input;
  // The code comes from the register the entry names, so it cannot drift from it.
  const source = section.key === 'earnings' ? configured('earnings').find(item => item.name === draft.name)
    : section.key === 'bonuses' ? configured('bonuses').find(item => item.name === draft.name)
      : section.key === 'deductions' ? configured('deductions').find(item => item.name === draft.name)
        : section.key === 'loans' ? (configured(draft.loanSource === 'Government Loan' ? 'governmentLoans' : 'loans').find(item => item.name === draft.payItem) || referenceRows('loan-types').find(row => row.name === draft.payItem)) : null;
  if (source?.code) draft = { ...draft, code: source.code };
  // Deduction Type follows the deduction's Deduction Configuration (11 Dec 2026).
  if (section.key === 'deductions' && source?.type) draft = { ...draft, type: source.type };
  // A capped earning shows the cap its Earning Configuration sets.
  // The Capped Amount is the employee's own; it is only kept while the earning is capped.
  // Capped Earning? follows the earning's Earning Configuration and is not edited here.
  if (section.key === 'earnings' || section.key === 'bonuses') draft = { ...draft, cappedEarning: source?.cappedEarning || draft.cappedEarning || 'No' };
  if ((section.key === 'earnings' || section.key === 'bonuses') && draft.cappedEarning !== 'Yes') draft = { ...draft, cappedAmount: '' };
  // Non-taxable Classification and Adjustment after Threshold follow the bonus's Bonus Configuration and are not edited here.
  if (section.key === 'bonuses' && source) { const taxability = draft.taxability || source.taxability; draft = { ...draft, classification: bonusClassification({ taxability }), adjustmentAfterThreshold: taxability === 'Non-taxable' ? (source.adjustmentAfterThreshold || '') : '' }; }
  if (section.key === 'previousEmployer' || section.key === 'previousPayroll') {
    const gross = Math.round((Number(draft.basicPay || 0) + Number(draft.taxableBonus || 0) + Number(draft.otherTaxable || 0)) * 100) / 100;
    draft = { ...draft, grossTaxable: gross.toFixed(2) };
  }
  if (section.key === 'basicPay') draft = withMwePlace(draft, mweRateRows());
  // Basic Pay rates (17 Dec 2026): a company formula that replaces a built-in rate (Computational Basis › Formulas,
  // in force from its Company assignment Effectivity Date for the employee's Employee Group) is used, as of the Basic
  // Pay Effective Date. For example Annual rate = Monthly × 13 also raises the daily, hourly and minute rates.
  if (section.key === 'basicPay') {
    const places = readPayrollRounding().basicPay;
    const person = employeeDirectory.find(item => item.code === personId) || null;
    let library = [];
    try { library = readComputationLibrary(readActiveCompanyId()); } catch { library = []; }
    const rates = basicPayRates({ amount: draft.amount, payType: draft.payType, workDays: draft.workDays, workHours: draft.workHours },
      // The current entry is shown as of today (or its own later Effectivity Date), so a formula active today shows in
      // today's rates; an older entry keeps the rates of its own Effectivity Date.
      { library, asOf: current ? [toIsoDate(draft.effectiveDate), localToday()].sort().pop() : (toIsoDate(draft.effectiveDate) || localToday()), employee: person });
    const fixed = value => roundTo(value, places).toFixed(places);
    const ratesFormula = rates.replaced.map(item => `${amountByCode(item.code)?.name || item.code}: ${item.formulaCode} ${item.name}`).join('; ');
    return { ...draft, annualRate: fixed(rates.annualRate), monthlyRate: fixed(rates.monthlyRate), dailyRate: fixed(rates.dailyRate), hourlyRate: fixed(rates.hourlyRate), minuteRate: fixed(rates.minuteRate), ratesFormula, ratesProblem: rates.problems.join(' ') };
  }
  // Variable Allowances rates (17 Dec 2026): the Basic Pay rules on the allowance's own amount and Unit Basis; a company
  // formula that replaces ALW-001 to ALW-005 (Computational Basis › Formulas, in force from its Effectivity Date for the
  // employee's Employee Group) is used, as of today or the allowance's later Effectivity Date.
  if (section.key === 'allowances') {
    const places = readPayrollRounding().basicPay;
    const person = employeeDirectory.find(item => item.code === personId) || null;
    let library = [];
    try { library = readComputationLibrary(readActiveCompanyId()); } catch { library = []; }
    const rates = allowanceRates({ amount: draft.amount, unitBasis: draft.unitBasis, workDays: draft.workDays, workHours: draft.workHours },
      { library, asOf: [toIsoDate(draft.effectiveDate), localToday()].sort().pop(), employee: person });
    const fixed = value => roundTo(value, places).toFixed(places);
    const ratesFormula = rates.replaced.map(item => `${amountByCode(item.code)?.name || item.code}: ${item.formulaCode} ${item.name}`).join('; ');
    return { ...draft, annualRate: fixed(rates.annualRate), monthlyRate: fixed(rates.monthlyRate), dailyRate: fixed(rates.dailyRate), hourlyRate: fixed(rates.hourlyRate), minuteRate: fixed(rates.minuteRate), ratesFormula, ratesProblem: rates.problems.join(' ') };
  }
  if (section.key === 'loans') {
    // A loan taken from a company loan configuration carries that loan's interest: principal × annual rate × term ÷ 12.
    const loanConfig = configured('loans').find(item => item.name === draft.payItem);
    // Slide 22: the rate is typed or taken from the loan setup. The setup's term is used when there is one, else the months between Start and End Date.
    const typedRate = draft.interestRate !== undefined && String(draft.interestRate).trim() !== '' ? Number(draft.interestRate) : null;
    // 11 Dec 2026: Terms is the employee's own (Company Loan Configuration no longer holds principal, rate or terms).
    // Interest = Principal x rate x Terms / 12; without Terms, the months from Start to End Date.
    const monthsBetween = monthsFromStartToEnd(draft);
    const rate = typedRate ?? (loanConfig && loanConfig.interest !== undefined && loanConfig.interest !== '' ? Number(loanConfig.interest || 0) : null);
    const terms = Number(draft.terms || 0) || (loanConfig ? Number(loanConfig.terms || 0) : 0);
    // 17 Dec 2026: a company formula that replaces LON-001 Loan interest, in force on the loan's Start Date, is used.
    let interestFormula = null;
    if (rate !== null) {
      let library = [];
      try { library = readComputationLibrary(readActiveCompanyId()); } catch { library = []; }
      interestFormula = loanInterest({ principal: draft.principal, rate, terms: terms || monthsBetween }, { library, asOf: toIsoDate(draft.startDate) || localToday(), employee: employeeDirectory.find(item => item.code === personId) || null });
    }
    const interest = rate !== null ? Math.round(interestFormula.interest * 100) / 100 : Number(draft.interest || 0);
    if (interestFormula?.replaced.length) draft = { ...draft, ratesFormula: interestFormula.replaced.map(item => `Loan interest: ${item.formulaCode} ${item.name}`).join('; ') };
    if (loanConfig && (draft.amount === undefined || String(draft.amount).trim() === '') && loanConfig.amortization) draft = { ...draft, amount: String(loanConfig.amortization) };
    // The loan runs for its Terms: End Date = Start + Terms months − 1 day. It is filled while blank
    // or still the date it filled before, so an End Date typed by hand is kept.
    if (terms > 0 && toIsoDate(draft.startDate) && (!String(draft.endDate || '').trim() || draft.endDate === draft.termsEndDate)) {
      const endDate = loanEndFromTerms(draft.startDate, terms);
      draft = { ...draft, endDate, termsEndDate: endDate };
    }
    draft = { ...draft, interest: String(interest) };
    const loanPlaces = readPayrollRounding().loans;
    // 11 Dec 2026: Total Loan = Principal + Interest; with no Principal, Amortization x the payouts from Start to End Date.
    // Accumulated Payment (Computed) = Amortization x the payouts already due today (to End Date / Hold Date), so Total Balance
    // has a value even when Principal and Interest are blank.
    const totalLoan = roundTo(totalOfLoan(draft), loanPlaces);
    const computedPaid = accumulatedComputed(draft, totalLoan, todayIso());
    if (computedPaid !== null) draft = { ...draft, accumulatedComputed: roundTo(computedPaid, loanPlaces).toFixed(loanPlaces) };
    const accumulated = Number(draft.accumulatedManual || 0) + Number(draft.accumulatedComputed || 0);
    const balance = Math.max(0, totalLoan - accumulated);
    // Master requirements §5.6: a scheduled amortization may never collect more
    // than the remaining balance, so the last instalment is the balance itself.
    const scheduled = draft.holdDate ? 0 : totalLoan > 0 ? Math.min(Number(draft.amount || 0), balance) : Number(draft.amount || 0);
    return {
      ...draft,
      totalLoan: totalLoan > 0 ? totalLoan.toFixed(loanPlaces) : '',
      balance: totalLoan > 0 ? balance.toFixed(loanPlaces) : '',
      scheduledDeduction: scheduled.toFixed(loanPlaces),
      loanStatus: totalLoan > 0 && balance <= 0 ? 'Paid' : draft.holdDate ? 'On hold' : totalLoan > 0 && scheduled < Number(draft.amount || 0) ? 'Final instalment' : 'Active',
    };
  }
  if (section.key === 'deductions') {
    // §6.2: a deduction terminates when the outstanding balance reaches zero or
    // the end date passes, so total and balance are derived rather than typed.
    const amount = Number(draft.amount || 0);
    const dedPlaces = readPayrollRounding().deductions;
    // 11 Dec 2026: with a Principal Amount, Total Deductions = Principal + Principal x rate x months / 12 (the months from
    // Start to End Date, else 12), and the Number of Deductions fills in as Total / Amount, rounded up. Both fill in while
    // blank (or zero) or still the value they filled before, so a typed value is kept. Without a principal: Amount x Number, else typed.
    const principal = Number(draft.principal || 0);
    if (principal > 0) {
      const interest = Math.round(principal * Number(draft.interestRate || 0) / 100 * (monthsFromStartToEnd(draft) || 12) / 12 * 100) / 100;
      const autoTotal = roundTo(principal + interest, dedPlaces).toFixed(dedPlaces);
      if (!Number(draft.total || 0) || draft.total === draft.totalAuto) draft = { ...draft, total: autoTotal, totalAuto: autoTotal };
      const autoCount = amount > 0 ? String(Math.ceil(Number(draft.total) / amount)) : '';
      if (autoCount && (!Number(draft.count || 0) || draft.count === draft.countAuto)) draft = { ...draft, count: autoCount, countAuto: autoCount };
    }
    // 11 Dec 2026: Total Deductions and Number of Deductions are optional. Without them (and no Principal) the total is
    // Amount x the payouts from Start to End Date; with no End Date either the deduction is open-ended and has no balance.
    // Accumulated Payment (Computed) = Amount x the payouts already due today, so it has a value whenever the Amount does.
    // A total that was filled in (from Number of Deductions or the End Date) is worked out again; only a typed one is kept.
    if (!(principal > 0) && draft.total && draft.total === draft.totalAuto) draft = { ...draft, total: '' };
    const total = totalOfDeduction(draft);
    if (!(principal > 0) && !Number(draft.total || 0) && total > 0) draft = { ...draft, totalAuto: total.toFixed(dedPlaces) };
    const computedPaid = accumulatedComputed(draft, total, todayIso());
    if (computedPaid !== null) draft = { ...draft, accumulated: roundTo(computedPaid, dedPlaces).toFixed(dedPlaces) };
    const accumulated = Number(draft.accumulated || 0) + Number(draft.accumulatedManual || 0);
    const balance = Math.max(0, total - accumulated);
    const endIso = toIsoDate(draft.endDate);
    const ended = Boolean(endIso) && endIso < new Date().toISOString().slice(0, 10);
    const scheduled = draft.holdDate || ended ? 0 : Math.min(amount, total > 0 ? balance : amount);
    return {
      ...draft,
      total: total > 0 ? total.toFixed(dedPlaces) : '',
      balance: total > 0 ? balance.toFixed(dedPlaces) : '',
      scheduledDeduction: scheduled.toFixed(dedPlaces),
      deductionStatus: total > 0 && balance <= 0 ? 'Paid' : ended ? 'Terminated — end date reached' : draft.holdDate ? 'On hold' : 'Active',
    };
  }
  return draft;
}

/**
 * Section-level recalculation for rules that depend on sibling rows or on YTD
 * utilisation rather than on a single record.
 *
 * §10.1 bonus non-taxable ceiling and §10.2 De Minimis ceilings are both
 * consumed in priority order across the whole set, so they cannot be resolved
 * one row at a time.
 */
function recalculateSection(section, rows, context = {}) {
  if (section.key === 'basicPay') return rows.map(row => withMwePlace(row, mweRateRows()));
  if (section.key === 'bonuses') {
    const ytdNonTaxable = Number(context.ytdNonTaxableBonus || 0);
    // §10.1: the ceiling is effective-dated configuration, read from the Bonus
    // Ceiling reference table rather than written into the calculation.
    const configuredCeiling = Number(effectiveReferenceRow('bonus-ceilings')?.ceiling || 0);
    const ordered = [...rows].sort((a, b) => Number(a.hierarchyPriority || 99) - Number(b.hierarchyPriority || 99));
    let used = ytdNonTaxable;
    const resolved = new Map();
    ordered.forEach(row => {
      const amount = Number(row.amount || 0);
      const annualCeiling = Number(row.annualThreshold || 0) || configuredCeiling;
      const perTransaction = Number(row.transactionThreshold || 0);
      const remainingAnnual = annualCeiling > 0 ? Math.max(0, annualCeiling - used) : amount;
      const cap = perTransaction > 0 ? Math.min(remainingAnnual, perTransaction) : remainingAnnual;
      // No Taxability to override it: the remaining ceiling is used first, only the excess is taxable.
      const nonTaxable = Math.min(amount, Math.max(0, cap));
      used += nonTaxable;
      resolved.set(row.id, {
        nonTaxableAmount: nonTaxable.toFixed(2),
        taxableAmount: Math.max(0, amount - nonTaxable).toFixed(2),
        remainingCeiling: annualCeiling > 0 ? Math.max(0, annualCeiling - used).toFixed(2) : '',
        thresholdNote: annualCeiling > 0 && nonTaxable < amount ? 'Ceiling exhausted — excess taxable' : '',
      });
    });
    return rows.map(row => ({ ...row, ...(resolved.get(row.id) || {}) }));
  }
  if (section.key === 'earnings') {
    // De Minimis rows consume their configured ceiling in entry order.
    const used = new Map();
    return rows.map(row => {
      if (row.classification !== 'De Minimis') return { ...row, nonTaxableAmount: '', taxableAmount: '', thresholdNote: '' };
      // The ceiling is the one of the De Minimis Benefit set in Earning Configuration (by name when none is set).
      const key = row.deMinimisBenefit || configured('earnings').find(item => item.name === row.name)?.deMinimisBenefit || row.name || row.code;
      const consumed = used.get(key) || 0;
      // A % of Minimum Wage or Per Day ceiling depends on the place and the overtime days, so payroll works it out.
      const rule = deMinimisRules(effectiveVersion('deMinimis', toIsoDate(row.effectiveDate) || new Date().toISOString().slice(0, 10))).find(item => item.name === key || item.code === key);
      if (rule && (rule.unit === DM_UNIT_PERCENT || rule.frequency === 'Daily')) return { ...row, nonTaxableAmount: '', taxableAmount: '', thresholdNote: '' };
      const split = deMinimisSplit(key, row.amount, consumed, row.effectiveDate);
      used.set(key, consumed + split.nonTaxable);
      return {
        ...row,
        nonTaxableAmount: split.nonTaxable.toFixed(2),
        taxableAmount: split.taxable.toFixed(2),
        thresholdNote: !split.rule ? 'No De Minimis ceiling configured' : split.taxable > 0 ? 'Excess is taxable' : '',
      };
    });
  }
  return rows;
}

/** The payroll runs that computed a line for this employee (any company), for the "used in payroll" lock. */
/**
 * The De Minimis threshold of a Fixed Earning and how much of it this year's payroll transactions have used:
 * the threshold and its basis come from the De Minimis Benefit set in Earning Configuration; Used adds the
 * non-taxable amount paid in the year's computed, not cancelled, transactions under that benefit, by every
 * earning that shares it (agreed 30 Oct 2026).
 */
/** The De Minimis classification and benefit Earning Configuration sets for an earning, for rows saved without them. */
const configuredDeMinimis = name => { const item = configured('earnings').find(entry => entry.name === name); return item ? { classification: item.taxability === 'Non-taxable' ? item.classification : '', deMinimisBenefit: item.deMinimisBenefit } : {}; };

function deMinimisStanding(draft, employeeCode) {
  if (draft.classification !== 'De Minimis') return {};
  const asOf = toIsoDate(draft.effectiveDate) || new Date().toISOString().slice(0, 10);
  const benefit = draft.deMinimisBenefit || draft.name;
  const rule = deMinimisRules(effectiveVersion('deMinimis', asOf)).find(row => row.name === benefit || row.code === benefit);
  const money = value => `₱ ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
  const rostered = employeeRoster.find(item => item.code === employeeCode);
  const year = asOf.slice(0, 4);
  let used = 0; let paid = false;
  try {
    for (let index = 0; rostered && index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !key.startsWith('atlas-payroll-runs-v1')) continue;
      const saved = JSON.parse(localStorage.getItem(key));
      // Used Threshold counts the ceiling's own period: the month for Monthly, the half year for Semi-Annual, else the year.
      const inPeriod = run => { const end = String(toIsoDate(run.periodEnd || run.payoutDate) || ''); return rule?.frequency === 'Monthly' ? end.slice(0, 7) === asOf.slice(0, 7) : rule?.frequency === 'Semi-Annual' ? semesterOf(end) === semesterOf(asOf) : end.startsWith(year); };
      (Array.isArray(saved) ? saved : []).filter(run => run.status !== 'Cancelled' && inPeriod(run)).forEach(run => {
        const line = (run.result?.lines || []).find(item => item.employeeId === rostered.employeeId && item.status === 'Computed');
        // Every earning tagged with the same De Minimis Benefit shares its threshold, so Used Threshold adds them all.
        (line?.earnings || []).filter(item => item.name === draft.name || (item.classification === 'De Minimis'
          && (item.deMinimisBenefit || configuredDeMinimis(item.name).deMinimisBenefit || item.name) === benefit))
          .forEach(item => { paid = true; used += Number(item.amount || 0); });
      });
    }
  } catch { /* an unreadable store means nothing is known to be used */ }
  if (!rule) return { deMinimisThreshold: 'No threshold set for this benefit', deMinimisBasis: '—', deMinimisPaid: paid, deMinimisUsed: money(used), deMinimisRemaining: '—' };
  // A % of Minimum Wage or Per Day ceiling is worked out per payroll, so there is no running Remaining Threshold.
  if (rule.unit === DM_UNIT_PERCENT || rule.frequency === 'Daily') return { deMinimisThreshold: rule.unit === DM_UNIT_PERCENT ? `${rule.ceiling}% of minimum wage` : money(rule.ceiling), deMinimisBasis: rule.frequency, deMinimisPaid: paid, deMinimisUsed: money(used), deMinimisRemaining: 'Worked out in each payroll' };
  return { deMinimisThreshold: money(rule.ceiling), deMinimisBasis: rule.frequency, deMinimisPaid: paid, deMinimisUsed: money(used), deMinimisRemaining: money(Math.max(0, rule.ceiling - used)) };
}

const REMARKS_MAX = 250;
const PAY_ITEM_SECTIONS = ['earnings', 'bonuses', 'deductions', 'loans'];
// The entries that show Multi-currency Details when the employee has more than one currency (Employee Record › Multi-Currency).
const MULTI_CURRENCY_SECTIONS = ['earnings', 'bonuses', 'deductions', 'loans'];
const POSTED_RUN_STATUSES = ['Posted', 'Locked'];
/** Every field of a section a user can see or filter on: the table columns first, then the form fields the table leaves out. */
function allFieldsOf(section) {
  const seen = new Set();
  const out = [];
  section.columns.forEach(([key, label]) => { if (!seen.has(key)) { seen.add(key); out.push([key, label]); } });
  section.fields.forEach(([key, label, type]) => { if (!seen.has(key) && !['heading', 'status'].includes(type)) { seen.add(key); out.push([key, label]); } });
  return out;
}
/** A value as text for export and filters: a split per currency reads "PHP: 50; JPY: 50". */
function plainValue(key, value) {
  if (value && typeof value === 'object') return Object.entries(value).map(([name, part]) => `${name}: ${part}`).join('; ');
  const shown = formatCell(key, value);
  return shown === '—' ? '' : String(shown ?? '');
}
/**
 * The taxable rows payroll generated for this employee when a De Minimis threshold ran out (Adjustment after Threshold),
 * from Draft on. Shown read-only in Fixed Earnings and exported with it.
 */
function generatedEarningRows(employeeCode) {
  const rostered = employeeRoster.find(item => item.code === employeeCode) || currentRoster().find(item => item.code === employeeCode);
  if (!rostered) return [];
  const out = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !key.startsWith('atlas-payroll-runs-v1')) continue;
      const saved = JSON.parse(localStorage.getItem(key));
      (Array.isArray(saved) ? saved : []).filter(run => !['Cancelled', 'Open'].includes(run.status)).forEach(run => {
        const line = (run.result?.lines || []).find(item => item.employeeId === rostered.employeeId && item.status === 'Computed');
        (line?.earnings || []).forEach((item, position) => {
          if (item.classification !== 'Taxable Allowance' || !/De Minimis/.test(String(item.source || ''))) return;
          out.push({ id: `generated-${run.transactionNumber}-${position}`, generated: true, dateCreated: toIsoDate(run.periodEnd) || '', code: item.code, name: item.name, amount: String(item.amount), taxability: 'Taxable', type: 'Taxable Allowance', source: `System generated: ${item.source} (${run.transactionNumber})` });
        });
      });
    }
  } catch { /* an unreadable store shows no generated rows */ }
  return out;
}

function readRunsOfEmployee(employeeCode) {
  const rostered = employeeRoster.find(item => item.code === employeeCode);
  if (!rostered) return [];
  const runs = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !key.startsWith('atlas-payroll-runs-v1')) continue;
      const saved = JSON.parse(localStorage.getItem(key));
      (Array.isArray(saved) ? saved : []).forEach(run => {
        const line = (run.result?.lines || []).find(item => item.employeeId === rostered.employeeId && item.status === 'Computed');
        if (line) runs.push({ transactionNumber: run.transactionNumber, status: run.status, payoutDate: run.payoutDate, periodEnd: run.periodEnd, items: { earnings: (line.earnings || []).map(item => item.name), bonuses: (line.bonuses || []).map(item => item.name), deductions: (line.deductions || []).map(item => item.name), loans: (line.loans || []).map(item => item.name) } });
      });
    }
  } catch { /* an unreadable store means nothing is known to be used */ }
  return runs;
}
/** A Minimum Wage Earner is paid exactly the MWE daily rate: the daily rate worked out from the Basic Pay Amount may be neither above nor below it. */
function mweRateMismatch(draft, rate) {
  const daily = Number(draft.dailyRate || 0);
  if (!rate || !(daily > 0)) return '';
  const tolerance = 0.5 / 10 ** readPayrollRounding().basicPay;
  const where = mwePlaceName(draft);
  if (daily < rate.dailyRate - tolerance) return `The daily rate ${peso(daily)} is below the ${where} minimum wage of ${peso(rate.dailyRate)}`;
  if (daily > rate.dailyRate + tolerance) return `The daily rate ${peso(daily)} is above the ${where} minimum wage of ${peso(rate.dailyRate)}`;
  return '';
}
const peso = value => `₱ ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;

/** Slide 22: only loans that apply to the employee can be picked, by Employee Group or by assignment. */
function applicableLoanNames(employee) {
  const entry = employee ? employeeDirectory.find(item => item.code === employee.id || item.name === employee.name) || { code: employee.id, name: employee.name } : null;
  const covering = configured('loans').filter(item => !entry || coversEmployee(item.applicability, entry));
  return covering.length || !configured('loans').length ? (covering.length ? covering.map(item => item.name) : referenceValues('loan-types')) : [];
}

function EntryModal({ section, record, onClose, onSave, preview, setup = {}, employee = null, left = 0, limited = false }) {
  // The Basic Pay rates follow the company formulas in force for this employee's Employee Group (17 Dec 2026).
  const normalizeFor = (sec, row) => normalizePayrollRecord(sec, row, employee?.id || '');
  const [draft, setDraft] = useState(() => normalizeFor(section, { dateCreated: createdToday(), ...(section.key === 'basicPay' && !record?.id ? { workDays: String(setup.workDays || 261), workDaysType: 'Per Year', workHours: String(setup.workHours || 8) } : {}), ...(section.key === 'costAllocation' && !record?.id ? { percentage: String(left) } : {}), ...(section.key === 'allowances' && !record?.id ? { workDays: String(setup.workDays || 261), workDaysType: 'Work Days per Year', workHours: String(setup.workHours || 8), effectiveDate: today } : {}), ...(section.key === 'bonuses' && !record?.id ? { annualThreshold: String(referenceValues('bonus-ceilings', 'ceiling')[0] || ''), effectiveDate: today } : {}), ...(['earnings', 'deductions', 'loans'].includes(section.key) && !record?.id && setup.paymentMode ? { paymentMode: setup.paymentMode } : {}), ...(MULTI_CURRENCY_SECTIONS.includes(section.key) && !record?.id ? { currency: employeeCurrencies(employee?.id)[0], splitBy: 'Percentage' } : {}), ...record, ...(MULTI_CURRENCY_SECTIONS.includes(section.key) ? { currencies: employeeCurrencies(employee?.id) } : {}) }));
  const [reason, setReason] = useState('');
  // Pay-affecting sections keep an employee-level audit, with optional remarks.
  const audited = AUDITED_SECTIONS.includes(section.key);
  // A form that already has a Remarks field uses it as the change remarks, so Remarks is not asked twice.
  const hasRemarksField = section.fields.some(field => field[0] === 'remarks');
  // De Minimis: warn while the amount is typed, not only after saving (§10.2).
  const previewed = preview?.(draft);
  // De Minimis threshold, basis, used and remaining, shown read-only on a Fixed Earning (not stored with it).
  const shown = section.key === 'earnings' ? { ...draft, ...deMinimisStanding(draft, employee?.id) } : draft;
  const ceilingWarning = draft.classification === 'De Minimis' && previewed?.thresholdNote
    ? (Number(previewed.taxableAmount) > 0 ? `Over the De Minimis ceiling: ₱ ${Number(previewed.nonTaxableAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })} stays non-taxable and ₱ ${Number(previewed.taxableAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })} ${previewed.thresholdNote.replace(/^Excess /, '')}.` : `${previewed.thresholdNote} for ${draft.name || 'this benefit'} — the whole amount stays non-taxable.`)
    : '';
  // MWE: warn while the rate is typed when it falls below the minimum wage for the place and date.
  const mweWarning = (() => {
    if (section.key !== 'basicPay' || draft.mwe !== 'Yes' || !draft.mweLocalityName) return '';
    const rate = mweRateOn(mweRateRows(), draft, draft.effectiveDate);
    if (!rate) return `No active MWE rate is on file for ${mwePlaceName(draft)} on this date.`;
    // A rate that is not the MWE rate is reported when the entry is saved, like the other save errors.
    return '';
  })();
  // Computed values (rates, totals, balances, codes) follow the entry as it is filled in.
  // Changing one MWE place field clears the narrower choices below it, which may no longer apply.
  const narrower = key => (section.key === 'basicPay' && MWE_PLACE_FIELDS.includes(key) ? Object.fromEntries(MWE_PLACE_FIELDS.slice(MWE_PLACE_FIELDS.indexOf(key) + 1).map(field => [field, ''])) : null);
  const change = (key, value) => setDraft(previous => normalizeFor(section, { ...previous, ...narrower(key), ...(key === 'name' ? (section.key === 'earnings' ? earningDefaults(value) : section.key === 'bonuses' ? bonusDefaults(value) : {}) : {}), ...(key === 'loanSource' && section.key === 'loans' ? { payItem: '' } : {}), ...(key === 'splitBy' ? { currencySplit: {} } : {}), [key]: value }));
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}><section className="modal employee-entry-modal" role="dialog" aria-modal="true" aria-label={`${record?.id ? 'Edit' : 'Add'} ${section.title.replace('13th Month Pay and ', '')}`}><header><h2>{record?.id ? 'Edit' : 'Add'} {section.title.replace('13th Month Pay and ', '')}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header><form onSubmit={e => { e.preventDefault(); onSave(normalizeFor(section, draft), hasRemarksField ? String(draft.remarks || '').trim() : reason.trim()); }}>{ceilingWarning && <p className="lifecycle-warning deminimis-warning" role="alert">{ceilingWarning}</p>}{mweWarning && <p className="lifecycle-warning deminimis-warning" role="alert">{mweWarning}</p>}{['basicPay', 'allowances', 'loans'].includes(section.key) && draft.ratesFormula && <p className="field-hint basic-pay-formula-note" role="note">Company formula used {section.key === 'loans' ? 'for the interest' : 'for the rates'}: {draft.ratesFormula}.</p>}{['basicPay', 'allowances'].includes(section.key) && draft.ratesProblem && <p className="lifecycle-warning" role="alert">{draft.ratesProblem}</p>}{limited && <p className="lifecycle-warning" role="note">Used in a posted payroll: only Hold Date and Remarks can be changed. To change anything else, add a new entry with a new Effectivity Date.</p>}<div className="employee-form-grid" data-section={section.key}>{section.fields.filter(field => typeof field[4] !== 'function' || field[4](shown)).map(field => section.key === 'basicPay' && ['periodStart', 'periodEnd'].includes(field[0]) ? [field[0], field[1], field[2], periodsForFrequency(setup.paymentMode), field[4]] : section.key === 'loans' && field[0] === 'payItem' ? [field[0], field[1], field[2], draft => (draft.loanSource === 'Government Loan' ? field[3](draft) : applicableLoanNames(employee)), field[4]] : field).map(field => { const fixed = limited && !['holdDate', 'remarks'].includes(field[0]) && !['heading', 'status'].includes(field[2]); const required = !fixed && isRequired(section, field, shown); return <label key={field[0]} className={`ef-${field[0]}`}>{field[1]} {required && <span className="required">*</span>}{fixed ? <input value={plainValue(field[0], shown[field[0]])} readOnly aria-label={`${field[1]} (locked)`} /> : <InputField field={field} draft={shown} value={shown[field[0]]} required={required} onChange={value => change(field[0], value)} />}{section.key === 'earnings' && field[0] === 'amount' && !fixed && computesInPayroll(shown.name) && <small className="field-hint">Optional: leave blank and payroll computes it from Earning Configuration (Auto-compute). A typed amount is paid as typed.</small>}</label>; })}{audited && !hasRemarksField && <label className="employee-change-reason">Remarks<textarea value={reason} placeholder="Optional — kept in the employee change history." onChange={event => setReason(event.target.value)} /></label>}</div><footer className="modal-actions sticky-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button className="button primary">{record?.id ? 'Save' : 'Add'}</button></footer></form></section></div>;
}

function ConfirmDelete({ name, onClose, onDelete, askReason = false }) {
  const [reason, setReason] = useState('');
  return <div className="modal-backdrop"><section className="modal delete-modal" role="dialog" aria-modal="true" aria-label="Delete entry"><header><h2>Delete entry</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header><div className="modal-body"><div className="delete-copy"><div className="delete-icon"><Trash /></div><div><h3>Delete “{name}”?</h3><p>This employee payroll entry will be removed.</p></div></div>{askReason && <label className="employee-change-reason">Remarks<textarea value={reason} onChange={event => setReason(event.target.value)} placeholder="Optional — kept in the employee change history." /></label>}<div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button danger" onClick={() => onDelete(reason.trim())}>Delete</button></div></div></section></div>;
}

/**
 * The active earnings a covered employee is entitled to, from Earning
 * Configuration, that the record does not already hold. Editing one saves the
 * employee's own copy.
 */
function inheritedEarnings(rows, employee) {
  if (!employee) return [];
  const entry = employeeDirectory.find(item => item.code === employee.id || item.name === employee.name) || { code: employee.id, name: employee.name };
  const present = new Set(rows.flatMap(row => [row.code, row.name]).filter(Boolean));
  return configured('earnings')
    .filter(item => Number(item.defaultAmount || 0) > 0 && coversEmployee(item.applicability, entry))
    .filter(item => !present.has(item.code) && !present.has(item.name))
    .map(item => normalizePayrollRecord({ key: 'earnings' }, {
      id: `cfg-${item.code}`, inherited: true, source: 'From Earning Configuration', dateCreated: today,
      code: item.code, name: item.name, amount: item.defaultAmount, paymentMode: item.paymentMode, frequency: item.frequency,
      type: item.type, grossUp: item.grossUp, cappedEarning: item.cappedEarning || 'No', taxability: item.taxability, classification: item.classification === 'De Minimis' ? 'De Minimis' : item.classification === 'Receivable' ? 'Reimbursement' : 'Regular',
      effectiveDate: item.effectivityDate, periodStart: item.periodStart, periodEnd: item.periodEnd, holdDate: item.holdDate,
    }));
}

function EmployeeSection({ section, rows, setRows, notify, initiallyOpen, onOpenBulk, context = {}, employee = null }) {
  const { actor } = useRole();
  const audited = AUDITED_SECTIONS.includes(section.key) && Boolean(employee?.id);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [open, setOpen] = useState(initiallyOpen);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [query, setQuery] = useState('');
  const [filterKey, setFilterKey] = useState('');
  const [filterValue, setFilterValue] = useState('');
  const [sort, setSort] = useState({ key: '', dir: 'asc' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(5);
  const uploadRef = useRef(null);
  const allRows = section.key === 'earnings' ? [...rows, ...inheritedEarnings(rows, employee), ...(employee ? generatedEarningRows(employee.id) : [])] : rows;
  // Slide 7: a Basic Pay entry already used in a payroll cannot be changed or deleted; a change is a new version.
  // A pay item (25 Nov 2026): it stays editable while its payroll is not posted; once a posted payroll used it, only Hold Date
  // and Remarks can change and a new amount is a new entry with a new Effectivity Date. It can be deleted only while no payroll,
  // not even an Open one, has picked it up.
  const runsOfEmployee = useMemo(() => (employee ? readRunsOfEmployee(employee.id) : []), [employee, rows]);
  const usedBy = useMemo(() => {
    if (!employee) return new Map();
    if (section.key === 'basicPay') return basicPayUsage(rows, runsOfEmployee);
    return PAY_ITEM_SECTIONS.includes(section.key) ? recordUsage(section.key, rows, runsOfEmployee.filter(run => POSTED_RUN_STATUSES.includes(run.status))) : new Map();
  }, [section.key, rows, employee, runsOfEmployee]);
  const linkedBy = useMemo(() => (PAY_ITEM_SECTIONS.includes(section.key) && employee ? recordUsage(section.key, rows, runsOfEmployee) : usedBy), [section.key, rows, employee, runsOfEmployee, usedBy]);
  const [blankOnly, setBlankOnly] = useState(false);
  const filterFields = allFieldsOf(section);
  const setup = useMemo(() => { // An employee added in the Masterfile is not in the seed roster, so the current roster (which includes new hires) is read too.
    const rostered = employee ? (employeeRoster.find(item => item.code === employee.id) || currentRoster().find(item => item.code === employee.id)) : null; return { workDays: rostered?.payroll?.factorDays, workHours: rostered?.payroll?.workHoursPerDay, paymentMode: rostered?.payroll?.paymentMode }; }, [employee]);
  const cellText = (row, key) => String(formatCell(key, row[key]) ?? '');
  const matchedRows = allRows
    .filter(row => !query.trim() || section.columns.some(([key]) => cellText(row, key).toLowerCase().includes(query.trim().toLowerCase())))
    .filter(row => !filterKey || (blankOnly ? !plainValue(filterKey, row[filterKey]).trim() : !filterValue.trim() || plainValue(filterKey, row[filterKey]).toLowerCase().includes(filterValue.trim().toLowerCase())))
    .sort((a, b) => (sort.key ? cellText(a, sort.key).localeCompare(cellText(b, sort.key), undefined, { numeric: true }) * (sort.dir === 'asc' ? 1 : -1) : 0));
  const pageCount = Math.max(1, Math.ceil(matchedRows.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const shownRows = matchedRows.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const sortBy = key => setSort(previous => (previous.key === key ? { key, dir: previous.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  const previewRow = draft => {
    const probe = { ...draft, id: draft.id && !draft.inherited ? draft.id : '__draft' };
    const siblings = probe.id === '__draft' ? [probe, ...rows] : rows.map(row => (row.id === probe.id ? probe : row));
    return recalculateSection(section, siblings, context).find(row => row.id === probe.id);
  };
  const save = (draft, reason = '') => {
    let completionNote = '';
    const entryIssues = entryProblems(section.key, draft, section.fields, section.fields.filter(field => isRequired(section, field, draft)).map(field => field[0]), { rows, hireDate: employee?.hireDate });
    if (entryIssues.length) { notify({ type: 'error', message: entryIssues[0] }); return; }
    // An entry a posted payroll used keeps its split; only Hold Date and Remarks are being changed.
    if (MULTI_CURRENCY_SECTIONS.includes(section.key) && (draft.currencies || []).length > 1 && !(draft.id && usedBy.has(draft.id))) {
      const split = draft.currencySplit || {};
      if (draft.currencies.some(item => !String(split[item] ?? '').trim() || Number.isNaN(Number(split[item])))) { notify({ type: 'error', message: `Enter the ${draft.splitBy === 'Amount' ? 'amount' : 'percentage'} for each currency.` }); return; }
      if (draft.splitBy !== 'Amount' && Math.abs(draft.currencies.reduce((sum, item) => sum + Number(split[item]), 0) - 100) > 0.001) { notify({ type: 'error', message: 'The currency percentages must total 100%.' }); return; }
      // Split by Amount: the Earning Amount payroll reads is the first currency's amount.
      if (draft.splitBy === 'Amount') draft = { ...draft, amount: String(split[draft.currencies[0]]) };
    }
    if (section.key === 'bankInformation' && rows.some(row => row.id !== draft.id && row.accountNumber && row.accountNumber === draft.accountNumber)) {
      notify({ type: 'error', message: 'This bank account number is already registered for the employee.' }); return;
    }
    if (section.key === 'loans' && draft.reference) {
      if (!/^[A-Za-z0-9][A-Za-z0-9\-_/]{0,29}$/.test(draft.reference)) {
        notify({ type: 'error', message: 'Reference Number can have letters, numbers and dashes only, up to 30 characters.' }); return;
      }
      if (rows.some(row => row.id !== draft.id && String(row.reference || '').toLowerCase() === draft.reference.toLowerCase())) {
        notify({ type: 'error', message: `Reference Number ${draft.reference} is already used by another loan of this employee.` }); return;
      }
    }
    if (section.key === 'basicPay') {
      // Slide 7: conflicting or overlapping effective-dated records are prevented.
      const sameDate = rows.find(row => row.id !== draft.id && toIsoDate(row.effectiveDate) && toIsoDate(row.effectiveDate) === toIsoDate(draft.effectiveDate));
      if (sameDate) { notify({ type: 'error', message: 'A Basic Pay entry with this Effectivity Date already exists. Enter a new Effectivity Date to create a new version.' }); return; }
      if (draft.mwe === 'Yes' && draft.mweLocalityName) {
        const mweIssue = mweRateMismatch(draft, mweRateOn(mweRateRows(), draft, draft.effectiveDate));
        if (mweIssue) { notify({ type: 'error', message: `${mweIssue}. Enter the MWE rate for a Minimum Wage Earner.` }); return; }
      }
      const periodIssues = basicPayPeriodProblems(draft, setup.paymentMode);
      if (periodIssues.length) { notify({ type: 'error', message: periodIssues[0] }); return; }
    }
    if (draft.id && usedBy.has(draft.id)) {
      const before = rows.find(row => row.id === draft.id) || {};
      const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
      const changedOther = section.key === 'basicPay' || section.fields.some(([key, , type]) => !['holdDate', 'remarks'].includes(key) && !['computed', 'heading', 'status'].includes(type) && !same(before[key], draft[key]));
      if (changedOther) { notify({ type: 'error', message: `This ${section.title} entry was used by ${usedBy.get(draft.id).join(', ')}: only Hold Date and Remarks can be changed. Add a new entry with a new Effectivity Date.` }); return; }
    }
    if (String(draft.remarks || '').length > REMARKS_MAX) { notify({ type: 'error', message: `Remarks can be up to ${REMARKS_MAX} characters.` }); return; }
    // One entry per employee, code, name and Effectivity Date (25 Nov 2026).
    if (['earnings', 'bonuses', 'deductions'].includes(section.key) && toIsoDate(draft.effectiveDate)) {
      const keyOf = row => `${String(row.code || '').toLowerCase()}|${String(row.name || '').toLowerCase()}|${toIsoDate(row.effectiveDate)}`;
      if (rows.some(row => row.id !== draft.id && !row.generated && keyOf(row) === keyOf(draft))) { notify({ type: 'error', message: `${draft.name || 'This item'} already has an entry with Effectivity Date ${formatCell('effectiveDate', toIsoDate(draft.effectiveDate))}. Use a different Effectivity Date.` }); return; }
    }
    if (section.key === 'bonuses' && Number(draft.transactionThreshold) > 0 && Number(draft.annualThreshold) > 0 && Number(draft.transactionThreshold) > Number(draft.annualThreshold)) {
      notify({ type: 'error', message: 'The Per Transaction Non-Taxable Threshold cannot be more than the Annual Non-Taxable Threshold.' }); return;
    }
    if (section.key === 'loans') {
      const before = rows.find(row => row.id === draft.id);
      const config = configured('loans').find(item => item.name === draft.payItem);
    }
    const { inherited, ...entry } = draft;
    const own = inherited ? { ...entry, id: undefined, source: 'From Earning Configuration (edited)' } : entry;
    let nextRows = own.id ? rows.map(row => row.id === own.id ? own : row) : [{ ...own, id: Math.max(0, ...rows.map(row => Number(row.id) || 0)) + 1 }, ...rows];
    // A new entry with the same code and name and a later Effectivity Date holds the earlier one from that date (as in Dorado).
    if (!own.id && ['earnings', 'bonuses', 'deductions'].includes(section.key) && toIsoDate(own.effectiveDate)) {
      const from = toIsoDate(own.effectiveDate);
      let heldCount = 0;
      nextRows = nextRows.map(row => {
        if (row === nextRows[0] || toIsoDate(row.holdDate) || String(row.code || '') !== String(own.code || '') || String(row.name || '') !== String(own.name || '') || !(toIsoDate(row.effectiveDate) && toIsoDate(row.effectiveDate) < from)) return row;
        heldCount += 1;
        return { ...row, holdDate: from, autoHold: { by: 'newer entry', reason: `Replaced from ${from}` } };
      });
      if (heldCount) completionNote += ` The earlier ${own.name} entr${heldCount === 1 ? 'y is' : 'ies are'} held from ${formatCell('holdDate', from)}.`;
    }
    if (section.key === 'costAllocation') {
      const totalPercentage = nextRows.reduce((total, row) => total + Number(row.percentage || 0), 0);
      if (totalPercentage > 100) { notify({ type: 'error', message: 'Cost allocation cannot exceed 100%.' }); return; }
      if (totalPercentage < 100) completionNote = ` ${100 - totalPercentage}% remains unallocated.`;
    }
    if (section.key === 'allotment' && nextRows.reduce((total, row) => total + Number(row.percentage || 0), 0) > 100) {
      notify({ type: 'error', message: 'Net-pay allotment percentages cannot exceed 100%.' }); return;
    }
    const recalculated = recalculateSection(section, nextRows, context);
    if (audited) {
      const before = rows.find(row => row.id === own.id);
      const changes = recordChanges(section.fields, before || {}, own);
      if (!before || changes.length) logEmployeeChange({ employeeId: employee.id, section: section.key, action: before ? 'Changed' : inherited ? 'Overridden from configuration' : 'Added', item: own.name || own.payItem || own.type || section.title, reason, changes, actor });
    }
    const thresholdNote = recalculated.find(row => row.id === draft.id)?.thresholdNote;
    setRows(recalculated);
    setEditing(null); notify({ type: 'success', message: `${section.title} entry ${draft.id ? 'updated' : 'added'} successfully.${completionNote}${thresholdNote ? ` ${thresholdNote}.` : ''}` });
  };
  const importRows = e => {
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const lines = String(reader.result).split(/\r?\n/).filter(Boolean);
      const headers = lines[0]?.split(',').map(value => value.replaceAll('"', '').trim().toLowerCase()) || [];
      const labels = Object.fromEntries(section.fields.map(field => [field[1].toLowerCase(), field[0]]));
      const unknownHeaders = headers.filter(header => header && !labels[header]);
      const errors = unknownHeaders.map(header => ({ row: 1, field: header, reason: `Column "${header}" is not a ${section.title} field.` }));
      const parsed = lines.slice(1).map((line, index) => {
        const values = line.split(',').map(value => value.replace(/^"|"$/g, '').trim()); const row = { id: Date.now() + index };
        headers.forEach((header, i) => { if (labels[header]) row[labels[header]] = values[i]; });
        if (Object.keys(row).length <= 1) errors.push({ row: index + 2, reason: `No ${section.title} value on this row.` });
        // A Fixed Earning without a Payment Mode takes the employee's; several Frequency periods in one cell are separated by semicolons.
        if (section.key === 'earnings') { if (!row.currency) row.currency = employeeCurrencies(employee?.id)[0]; if (!row.paymentMode && setup.paymentMode) row.paymentMode = setup.paymentMode; if (row.frequency) row.frequency = row.frequency.replaceAll(';', ','); }
        return normalizePayrollRecord(section, row, employee?.id || '');
      });
      const added = parsed.filter(row => Object.keys(row).length > 1);
      if (['basicPay', 'earnings', 'bonuses', 'deductions', 'loans'].includes(section.key)) {
        const requiredOf = row => section.fields.filter(field => isRequired(section, field, row)).map(field => field[0]);
        const seenDates = new Set(rows.map(row => toIsoDate(row.effectiveDate)).filter(Boolean));
        added.forEach((row, index) => {
          const line = index + 2;
          // A field the form hides for this row (the MWE place when MWE is No) is not required of it either.
          requiredOf(row).filter(key => { const shown = section.fields.find(field => field[0] === key)?.[4]; return typeof shown !== 'function' || shown(row); }).forEach(key => { if (!String(row[key] ?? '').trim()) errors.push({ row: line, field: section.fields.find(field => field[0] === key)?.[1] || key, value: '', reason: 'Required.' }); });
          entryProblems(section.key, row, section.fields, []).forEach(problem => errors.push({ row: line, field: problem.split(' must')[0], reason: problem }));
          section.fields.filter(field => field[2] === 'select' && row[field[0]]).forEach(field => { const options = typeof field[3] === 'function' ? field[3](row) : field[3]; if (Array.isArray(options) && !options.includes(row[field[0]])) errors.push({ row: line, field: field[1], value: row[field[0]], reason: `Use one of: ${options.join(', ')}.` }); });
          if (section.key === 'basicPay') {
            basicPayPeriodProblems(row, setup.paymentMode).forEach(problem => errors.push({ row: line, field: 'Start / Period', reason: problem }));
            const iso = toIsoDate(row.effectiveDate);
            if (iso && seenDates.has(iso)) errors.push({ row: line, field: 'Effectivity Date', value: row.effectiveDate, reason: 'An entry with this Effectivity Date already exists.' });
            if (iso) seenDates.add(iso);
          }
        });
      }
      if (!added.length && !errors.length) errors.push({ reason: `No matching ${section.title} rows were found.` });
      if (section.key === 'costAllocation' && [...added, ...rows].reduce((total, row) => total + Number(row.percentage || 0), 0) > 100) errors.push({ field: 'Percentage', reason: 'Imported cost allocation would exceed 100%.' });
      if (section.key === 'allotment' && [...added, ...rows].reduce((total, row) => total + Number(row.percentage || 0), 0) > 100) errors.push({ field: 'Percentage', reason: 'Imported net-pay allotments would exceed 100%.' });
      if (errors.length) rejectUpload(file.name, errors, notify);
      else if (section.key === 'bankInformation' && new Set([...added, ...rows].map(row => row.accountNumber).filter(Boolean)).size !== [...added, ...rows].map(row => row.accountNumber).filter(Boolean).length) notify({ type: 'error', message: 'The import contains a duplicate bank account number.' });
      else { setRows(recalculateSection(section, [...added, ...rows], context)); notify({ type: 'success', message: `${added.length} ${section.title} entries imported.` }); }
    };
    reader.readAsText(file); e.target.value = '';
  };
  return <section className="employee-data-section" data-section={section.key}>
    <button className="employee-section-heading" onClick={() => setOpen(!open)}><span>{section.title}</span>{open ? <CaretUp /> : <CaretDown />}</button>
    {open && <div className="employee-section-body"><div className="employee-section-actions"><button className="button secondary" onClick={() => setEditing({})}><Plus /> Add entry</button>{PAY_ITEM_SECTIONS.includes(section.key) && <><button className="button secondary" onClick={() => exportSectionRows(section, matchedRows, 'xlsx', employee?.name)}>Export Excel</button><button className="button secondary" onClick={() => exportSectionRows(section, matchedRows, 'csv', employee?.name)}>Export CSV</button></>}</div>
      <div className="employee-table-tools">
        <div className="employee-table-search"><MagnifyingGlass /><input value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder="Search" aria-label={`Search ${section.title}`} /></div>
        <select value={filterKey} onChange={event => { setFilterKey(event.target.value); setFilterValue(''); setBlankOnly(false); setPage(1); }} aria-label={`Filter ${section.title} by column`}><option value="">Filter by column</option>{filterFields.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
        {filterKey && !blankOnly && <input value={filterValue} onChange={event => { setFilterValue(event.target.value); setPage(1); }} placeholder="Contains" aria-label="Filter value" />}
        {filterKey && <label className="filter-blank"><input type="checkbox" checked={blankOnly} onChange={event => { setBlankOnly(event.target.checked); setPage(1); }} /> Blank only</label>}
        {(query || filterKey || sort.key) && <button className="button secondary" onClick={() => { setQuery(''); setFilterKey(''); setFilterValue(''); setBlankOnly(false); setSort({ key: '', dir: 'asc' }); setPage(1); }}>Clear</button>}
      </div>
      <div className="employee-table-wrap"><table className="employee-table"><thead><tr>{section.columns.map(([key, label]) => <th key={label} aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}><button className="th-sort" onClick={() => sortBy(key)} aria-label={`Sort by ${label}`}>{label}{sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</button></th>)}<th>Action</th></tr></thead><tbody>{shownRows.length ? shownRows.map(row => <tr key={row.id}>{section.columns.map(([key]) => <td key={key}>{key === 'dmLink' ? <DeMinimisLinkIcon name={row.name} links={deMinimisLinks(configured('earnings'))} /> : section.key === 'earnings' && key === 'amount' && row.currency ? `${currencySymbol(row.currency)} ${Number(row.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}` : section.key === 'earnings' && key.startsWith('deMinimis') ? (() => { const standing = deMinimisStanding({ ...configuredDeMinimis(row.name), ...row }, employee?.id); return (key === 'deMinimisUsed' || key === 'deMinimisRemaining') && !standing.deMinimisPaid ? '—' : (standing[key] || '—'); })() : section.key === 'earnings' && key === 'currency' ? (row.currencies?.length > 1 && row.currencySplit ? row.currencies.map(item => { const code = /\(([A-Z]{3})\)$/.exec(item)?.[1] || item; const part = row.currencySplit[item]; return row.splitBy === 'Amount' ? `${currencySymbol(item)} ${Number(part || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}` : `${code} ${part || 0}%`; }).join(' · ') : (row.currency || 'Philippine Peso (PHP)')) : formatCell(key, row[key])}</td>)}<td><div className="row-actions always">{row.generated ? <span className="status-pill locked" title={row.source}>System generated</span> : usedBy.has(row.id) ? <><span className="status-pill locked" title={`Used by ${usedBy.get(row.id).join(', ')}. Add a new entry with a new Effectivity Date to change it.`}>Used in payroll</span>{section.key === 'basicPay' ? <button disabled aria-label="Edit" title="Used in payroll"><PencilSimple /></button> : <button onClick={() => setEditing(row)} aria-label="Edit" title="Only Hold Date and Remarks can be changed"><PencilSimple /></button>}<button disabled aria-label="Delete" title="Used in payroll"><Trash /></button></> : <><button onClick={() => setEditing(row)} aria-label="Edit"><PencilSimple /></button>{!row.inherited && (linkedBy.has(row.id) ? <button disabled aria-label="Delete" title={`Picked up by ${linkedBy.get(row.id).join(', ')}: only an entry no payroll has used can be deleted.`}><Trash /></button> : <button onClick={() => setDeleting(row)} aria-label="Delete"><Trash /></button>)}</>}</div></td></tr>) : <tr><td colSpan={section.columns.length + 1}><div className="empty-state compact"><h3>{allRows.length ? 'No entries match' : 'No entries yet'}</h3><p>{allRows.length ? 'Change the search or the filter.' : 'Add or upload this employee’s payroll data.'}</p></div></td></tr>}</tbody></table></div>
      <div className="employee-pagination"><span>Display <select value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }} aria-label="Items per page">{[5, 10, 20].map(size => <option key={size} value={size}>{size}</option>)}</select> per page · <strong>{matchedRows.length}</strong> item{matchedRows.length === 1 ? '' : 's'}</span><span className="employee-pager"><button onClick={() => setPage(currentPage - 1)} disabled={currentPage <= 1} aria-label="Previous page">‹</button>{currentPage} of {pageCount}<button onClick={() => setPage(currentPage + 1)} disabled={currentPage >= pageCount} aria-label="Next page">›</button></span></div>
    </div>}
    {editing && <EntryModal limited={Boolean(editing.id && section.key !== 'basicPay' && usedBy.has(editing.id))} section={section} record={editing.id ? editing : null} onClose={() => setEditing(null)} onSave={save} setup={setup} employee={employee} left={Math.max(0, 100 - rows.reduce((total, row) => total + Number(row.percentage || 0), 0))} preview={section.key === 'earnings' ? previewRow : undefined} />}
    {deleting && <ConfirmDelete askReason={audited} name={deleting.name || deleting.payItem || deleting.type || section.title} onClose={() => setDeleting(null)} onDelete={reason => { if (audited) logEmployeeChange({ employeeId: employee.id, section: section.key, action: 'Deleted', item: deleting.name || deleting.payItem || deleting.type || section.title, reason, changes: [], actor }); setRows(rows.filter(row => row.id !== deleting.id)); setDeleting(null); notify({ type: 'success', message: `${section.title} entry deleted.` }); }} />}
  </section>;
}

function ChangeHistory({ section, entries, onClose }) {
  const stamp = value => new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}><section className="modal employee-history-modal" role="dialog" aria-modal="true" aria-label={`${section.title} change history`}><header><h2>{section.title} — change history</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header><div className="modal-body">{entries.length ? <table className="employee-table"><thead><tr><th>When</th><th>By</th><th>Action</th><th>Item</th><th>Changes</th><th>Remarks</th></tr></thead><tbody>{entries.map(entry => <tr key={entry.id}><td>{stamp(entry.at)}</td><td>{entry.by}</td><td>{entry.action}</td><td>{entry.item}</td><td>{entry.changes.length ? entry.changes.map(change => <div key={change.field}>{change.label}: {change.from || '—'} → {change.to || '—'}</div>) : '—'}</td><td>{entry.reason || '—'}</td></tr>)}</tbody></table> : <div className="empty-state compact"><h3>No changes recorded yet</h3><p>Adds, edits and deletes made here are listed with who made them and why.</p></div>}</div></section></div>;
}

function CustomExport({ sections, onClose, onExport }) {
  const [selected, setSelected] = useState([sections[0].key]); const [format, setFormat] = useState('csv');
  return <div className="modal-backdrop"><section className="modal custom-export-modal" role="dialog" aria-modal="true" aria-label="Custom Export"><header><h2>Custom Export</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header><div className="modal-body"><p className="form-intro">Choose which sections to export.</p><div className="export-checklist">{sections.map(section => <label key={section.key}><input type="checkbox" checked={selected.includes(section.key)} onChange={() => setSelected(prev => prev.includes(section.key) ? prev.filter(key => key !== section.key) : [...prev, section.key])} /> {section.title}</label>)}</div><label className="export-format">Export File Format<select value={format} onChange={e => setFormat(e.target.value)}><option value="xlsx">Excel</option><option value="csv">CSV</option><option value="word">Word</option><option value="pdf">PDF / Print</option></select></label><div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button primary" disabled={!selected.length} onClick={() => onExport(selected, format)}>Export</button></div></div></section></div>;
}

/** One section exported to Excel or CSV with every field, including those the table leaves out (Phase 1 export behaviour). */
function exportSectionRows(section, rows, format, employeeName = 'Employee') {
  const fields = allFieldsOf(section);
  const values = rows.map(row => fields.map(([key]) => plainValue(key, row[key])));
  const stem = `${String(employeeName).toLowerCase().replace(/\s+/g, '-')}-${section.key}`;
  if (format === 'xlsx') download(`${stem}.xlsx`, makeXlsxSheets([{ name: section.title.slice(0, 31), rows: [fields.map(([, label]) => label), ...values] }]), XLSX_MIME);
  else download(`${stem}.csv`, [fields.map(([, label]) => label), ...values].map(line => line.map(cell => `"${String(cell).replaceAll('"', '""')}"`).join(',')).join('\n'));
}

function exportEmployeeData(data, selectedKeys, format, employeeName = 'Employee') {
  const selected = sectionDefinitions.filter(section => selectedKeys.includes(section.key));
  if (format === 'xlsx') {
    download(`${employeeName.toLowerCase().replace(/\s+/g, '-')}-payroll.xlsx`, makeXlsxSheets(selected.map(section => ({ name: section.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31), rows: [allFieldsOf(section).map(([, label]) => label), ...data[section.key].map(row => allFieldsOf(section).map(([key]) => plainValue(key, row[key])))] }))), XLSX_MIME);
    return true;
  }
  const csv = selected.map(section => {
    const headers = allFieldsOf(section).map(([, label]) => `"${label}"`).join(',');
    const rows = data[section.key].map(row => allFieldsOf(section).map(([key]) => `"${plainValue(key, row[key]).replaceAll('"', '""')}"`).join(',')).join('\n');
    return `${section.title}\n${headers}\n${rows}`;
  }).join('\n\n');
  if (format === 'pdf') {
    const popup = window.open('', '_blank', 'noopener,noreferrer'); if (!popup) return false;
    popup.document.write(`<html><head><title>Employee Payroll Allocation</title><style>body{font-family:Arial;padding:24px;white-space:pre-wrap}h1{color:#54248f}</style></head><body><h1>${employeeName} — Payroll Allocation</h1>${csv}<script>window.onload=()=>window.print()<\/script></body></html>`); popup.document.close(); return true;
  }
  if (format === 'word') download(`${employeeName.toLowerCase().replace(/\s+/g, '-')}-payroll.doc`, `<html><body><pre>${csv}</pre></body></html>`, 'application/msword'); else download(`${employeeName.toLowerCase().replace(/\s+/g, '-')}-payroll.csv`, csv);
  return true;
}

const bulkFieldRegistry = [
  { key: 'firstName', label: 'First Name', type: 'text', required: true },
  { key: 'lastName', label: 'Last Name', type: 'text', required: true },
  { key: 'middleName', label: 'Middle Name', type: 'text' },
  { key: 'birthdate', label: 'Birthdate', type: 'date' },
  { key: 'employmentStatus', label: 'Employment Status', type: 'select', options: ['Full-time', 'Part-time', 'Probationary', 'Inactive'] },
  { key: 'department', label: 'Department', type: 'text' },
  { key: 'jobTitle', label: 'Job Title', type: 'text' },
  { key: 'jobLevel', label: 'Job Level', type: 'text' },
  { key: 'costCenter', label: 'Cost Center', type: 'reference' },
  { key: 'officeLocation', label: 'Office Location', type: 'reference' },
  { key: 'reportingManager', label: 'Reporting Manager', type: 'reference' },
  { key: 'employeeGroup', label: 'Employee Group', type: 'reference' },
  { key: 'payFrequency', label: 'Pay Frequency', type: 'select', options: ['Weekly', 'Semi-monthly', 'Monthly'] },
  { key: 'payType', label: 'Pay Type', type: 'select', options: ['Monthly', 'Daily', 'Hourly'] },
  { key: 'bankCompanyCode', label: 'Bank Company Code', type: 'reference', sensitive: true },
  { key: 'paymentMode', label: 'Payment Mode', type: 'select', options: ['Bank Transfer', 'Check', 'Cash'] },
  { key: 'holidayGroup', label: 'Holiday Group', type: 'reference' },
];
const bulkStorageKey = 'atlas-employee-bulk-jobs-v1';
const bulkCompanyId = 'cmp-abc-001';

function parseBulkCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let index = 0; index < String(text || '').length; index += 1) {
    const character = text[index];
    if (character === '"' && text[index + 1] === '"' && quoted) { cell += '"'; index += 1; continue; }
    if (character === '"') { quoted = !quoted; continue; }
    if (character === ',' && !quoted) { row.push(cell); cell = ''; continue; }
    if ((character === '\n' || character === '\r') && !quoted) { if (character === '\r' && text[index + 1] === '\n') index += 1; row.push(cell); if (row.some(value => value.trim())) rows.push(row); row = []; cell = ''; continue; }
    cell += character;
  }
  if (cell || row.length) { row.push(cell); if (row.some(value => value.trim())) rows.push(row); }
  return rows;
}

function contentHash(text) {
  let hash = 2166136261;
  for (let index = 0; index < String(text || '').length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return `fnv-${(hash >>> 0).toString(16)}`;
}

function readBulkJobs() {
  try { const saved = JSON.parse(localStorage.getItem(bulkStorageKey)); return Array.isArray(saved) ? saved.filter(item => item.companyId === bulkCompanyId) : []; } catch { return []; }
}

function saveBulkJob(job) {
  const existing = readBulkJobs();
  localStorage.setItem(bulkStorageKey, JSON.stringify([job, ...existing.filter(item => item.jobId !== job.jobId)].slice(0, 50)));
  return job;
}

function BulkActions({ employees, setEmployees, notify }) {
  const [step, setStep] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [operation, setOperation] = useState('Update existing employees');
  const [selectedFields, setSelectedFields] = useState(['firstName', 'lastName', 'employmentStatus', 'department']);
  const [job, setJob] = useState(null);
  const [history, setHistory] = useState(readBulkJobs);
  const toggleField = field => setSelectedFields(previous => previous.includes(field) ? previous.filter(item => item !== field) : [...previous, field]);
  const updateJob = next => { saveBulkJob(next); setJob(next); setHistory(readBulkJobs()); };
  const downloadTemplate = () => {
    const headers = ['employeeCode', ...selectedFields];
    const sample = ['0000112345', ...selectedFields.map(key => key === 'employmentStatus' ? 'Full-time' : '')];
    downloadExcelTemplate('employee-bulk-update-template.xlsx', 'Employees', headers, [sample]);
    notify({ type: 'success', message: 'Bulk update template downloaded. Employee Code is immutable and must remain in the file.' });
  };
  /** The Import step of the Upload dialog: the workbook is read and validated as a whole; nothing is written until it is committed. */
  const stageFile = async file => {
    const sheet = await readTable(file, ['employeecode'], { columnsHint: 'Use the downloaded template: the first column is employeeCode.', dateFormat: 'iso' });
    if (sheet.error) { notify({ type: 'error', message: sheet.error }); return { ok: false, message: sheet.error }; }
    let outcome = { ok: true, message: 'File validated. Review the preview before committing.' };
    {
      const raw = toCsvText(sheet.headers, sheet.rows); const rows = sheet.rows.map(values => [...values]); const headers = sheet.headers.map(value => value.trim());
      const selectedHeaders = ['employeeCode', ...selectedFields]; const errors = []; const warnings = [];
      const unknown = headers.filter(header => !selectedHeaders.includes(header));
      const missing = selectedHeaders.filter(header => !headers.includes(header));
      if (unknown.length) errors.push({ row: 1, employeeCode: '', field: unknown.join(', '), code: 'UNKNOWN_FIELD', reason: 'Header is not in the selected field set.', rejectedValue: '[header]' });
      if (missing.length) errors.push({ row: 1, employeeCode: '', field: missing.join(', '), code: 'MISSING_FIELD', reason: 'Selected field is missing from the template.', rejectedValue: '' });
      const entries = []; const seen = new Set();
      rows.forEach((values, index) => {
        const rowNumber = sheet.rowNumbers?.[index] ?? index + 2; const record = Object.fromEntries(headers.map((header, position) => [header, String(values[position] || '').trim()])); const employeeCode = record.employeeCode;
        if (!employeeCode) { errors.push({ row: rowNumber, employeeCode: '', field: 'employeeCode', code: 'MISSING_EMPLOYEE', reason: 'Employee Code is required and immutable.', rejectedValue: '' }); return; }
        if (seen.has(employeeCode)) { errors.push({ row: rowNumber, employeeCode, field: 'employeeCode', code: 'DUPLICATE_EMPLOYEE', reason: 'Employee Code appears more than once in this attempt.', rejectedValue: employeeCode }); return; }
        seen.add(employeeCode);
        const current = employees.find(item => item.employeeCode === employeeCode || item.id === employeeCode);
        if (!current) { errors.push({ row: rowNumber, employeeCode, field: 'employeeCode', code: 'EMPLOYEE_NOT_FOUND', reason: 'Employee is outside the selected company or does not exist.', rejectedValue: employeeCode }); return; }
        selectedFields.forEach(fieldKey => {
          const metadata = bulkFieldRegistry.find(field => field.key === fieldKey); const value = record[fieldKey];
          if (metadata?.required && !value) errors.push({ row: rowNumber, employeeCode, field: fieldKey, code: 'REQUIRED_VALUE', reason: `${metadata.label} cannot be blank.`, rejectedValue: metadata.sensitive ? '[masked]' : value });
          if (metadata?.type === 'date' && value && Number.isNaN(Date.parse(value))) errors.push({ row: rowNumber, employeeCode, field: fieldKey, code: 'INVALID_DATE', reason: 'Use an unambiguous ISO date (YYYY-MM-DD).', rejectedValue: metadata.sensitive ? '[masked]' : value });
          if (metadata?.options && value && !metadata.options.includes(value)) errors.push({ row: rowNumber, employeeCode, field: fieldKey, code: 'INVALID_REFERENCE', reason: `Use one of: ${metadata.options.join(', ')}.`, rejectedValue: metadata.sensitive ? '[masked]' : value });
          if (!value && !metadata?.required) warnings.push({ row: rowNumber, employeeCode, field: fieldKey, code: 'BLANK_UPDATE', reason: 'Blank means retain the existing value.', rejectedValue: '' });
        });
        entries.push({ employeeCode, values: Object.fromEntries(selectedFields.map(fieldKey => [fieldKey, record[fieldKey] || ''])), snapshotVersion: Number(current.version || 1) });
      });
      const next = { jobId: `bulk-${Date.now()}`, companyId: bulkCompanyId, operation, fileName: file.name, fileHash: contentHash(raw), attemptNo: 1, selectedFields, uploadedAt: new Date().toISOString(), validatedAt: new Date().toISOString(), totalRows: rows.length, validRows: entries.filter(entry => !errors.some(error => error.employeeCode === entry.employeeCode && error.row > 1)).length, invalidRows: errors.filter(error => error.row > 1).length, status: errors.length ? 'Validation Failed' : 'Ready to Commit', errors, warnings, rows: entries, committedRows: 0 };
      updateJob(next); setStep(2);
      if (errors.length) {
        downloadErrorWorkbook(file.name, 'Employees', sheet.headers, sheet.rows, messagesByRow(errors.map(error => ({ row: error.row, reason: `${error.field ? `${error.field}: ` : ''}${error.reason}` })), sheet.rows.length));
        outcome = { ok: false, message: `${errors.length} validation ${errors.length === 1 ? 'issue' : 'issues'} found, so no employee data was changed. Check the downloaded file for details.` };
      }
      notify({ type: errors.length ? 'error' : 'success', message: errors.length ? `${errors.length} validation issue${errors.length === 1 ? '' : 's'} found. No employee data was changed; the error log has been downloaded.` : 'File validated. Review the preview before committing.' });
    }
    return outcome;
  };
  const commit = () => {
    if (!job || job.status !== 'Ready to Commit') return notify({ type: 'error', message: 'Resolve validation issues before committing.' });
    const conflicts = job.rows.filter(entry => { const current = employees.find(item => item.employeeCode === entry.employeeCode || item.id === entry.employeeCode); return !current || Number(current.version || 1) !== Number(entry.snapshotVersion || 1); });
    if (conflicts.length) { const next = { ...job, status: 'Validation Failed', errors: conflicts.map(entry => ({ row: 0, employeeCode: entry.employeeCode, field: 'version', code: 'CONCURRENCY_CONFLICT', reason: 'Employee changed after validation; re-upload a fresh attempt.', rejectedValue: '' })) }; updateJob(next); notify({ type: 'error', message: 'Commit blocked because employee data changed after validation.' }); return; }
    const nextEmployees = employees.map(employee => { const change = job.rows.find(entry => entry.employeeCode === employee.employeeCode || entry.employeeCode === employee.id); if (!change) return employee; const next = { ...employee, ...Object.fromEntries(Object.entries(change.values).filter(([, value]) => value !== '')), version: Number(employee.version || 1) + 1, updatedAt: new Date().toISOString() }; if (next.firstName || next.lastName) { next.name = [next.firstName, next.middleName, next.lastName].filter(Boolean).join(' '); next.initials = `${next.firstName?.[0] || ''}${next.lastName?.[0] || ''}`.toUpperCase(); } return next; });
    setEmployees(nextEmployees); const completed = { ...job, status: 'Completed', committedAt: new Date().toISOString(), committedRows: job.rows.length, errors: [], warnings: job.warnings || [] }; updateJob(completed); appendAuditEvent({ companyId: bulkCompanyId, actor: 'Client Admin', action: 'EmployeeBulkJobCommitted', entityType: 'BulkJob', entityId: job.jobId, summary: `${job.rows.length} employee records updated from ${job.fileName}.` }); setStep(3); notify({ type: 'success', message: `${job.rows.length} employee records committed to the canonical masterfile.` });
  };
  const downloadErrors = () => { if (!job?.errors?.length) return; const csv = ['row,employeeCode,field,code,reason,rejectedValue', ...job.errors.map(error => [error.row, error.employeeCode, error.field, error.code, error.reason, error.rejectedValue].map(value => `"${String(value || '').replaceAll('"', '""')}"`).join(','))].join('\n'); download(`${job.jobId}-errors.csv`, csv); };
  const reset = () => { setJob(null); setStep(0); };
  return <div className="employee-bulk"><div className="bulk-hero"><div><p className="eyebrow">Employee Masterfile / governed write channel</p><h1>Bulk Actions</h1><p>Stage, validate, preview and commit employee updates without writing directly from an uploaded file.</p></div><span className="controlled-badge"><ShieldCheck /> Company-scoped · {bulkCompanyId}</span></div><div className="bulk-stepper">{['Select fields', 'Upload', 'Validate & preview', 'Commit & history'].map((label, index) => <div key={label} className={`${step === index ? 'active' : ''} ${step > index ? 'complete' : ''}`}><span>{step > index ? <Check /> : index + 1}</span>{label}</div>)}</div>{step === 0 && <section className="bulk-card"><div className="bulk-card-heading"><div><h2>1. Choose a controlled operation</h2><p>Employee Code is immutable. Select only whitelisted fields that the actor is allowed to update.</p></div></div><label className="bulk-operation">Operation<select value={operation} onChange={event => setOperation(event.target.value)}><option>Update existing employees</option><option>Correct employee data</option></select></label><div className="bulk-field-list"><div className="bulk-field locked"><input type="checkbox" checked readOnly /><div><strong>employeeCode</strong><small>Employee Code · immutable identifier</small></div><span>Required</span></div>{bulkFieldRegistry.map(field => <label className="bulk-field" key={field.key}><input type="checkbox" checked={selectedFields.includes(field.key)} onChange={() => toggleField(field.key)} /><div><strong>{field.key}</strong><small>{field.label} · {field.type === 'reference' ? 'reference code required' : field.type}</small></div>{field.required && <span>Required</span>}</label>)}</div><div className="bulk-actions"><button className="button secondary" onClick={downloadTemplate}><FileCsv /> Download template</button><button className="button primary" disabled={!selectedFields.length} onClick={() => setStep(1)}>Continue <ArrowRight /></button></div></section>}{step === 1 && <section className="bulk-card"><div className="bulk-card-heading"><div><h2>2. Upload a staged attempt</h2><p>Upload the generated template. The file is hashed, scoped to this company, and validated before any canonical write.</p></div></div><div className="bulk-upload-box"><FileXls /><strong>Upload file</strong><span>Headers must match the selected field keys. Reference values use codes, not display labels.</span><button className="button primary" onClick={() => setImportOpen(true)}>Choose file</button><button className="button secondary" onClick={downloadTemplate}><FileXls /> Download template</button>{importOpen && <ImportDialog historyKey="employee-bulk-actions" onImport={stageFile} onClose={() => setImportOpen(false)} />}</div><div className="bulk-actions"><button className="button secondary" onClick={() => setStep(0)}>Back</button></div></section>}{step === 2 && <section className="bulk-card"><div className="bulk-card-heading"><div><h2>3. Validate and preview</h2><p>Review the exact row-level result. Invalid files never write to the masterfile.</p></div><span className={`status-pill ${job?.status === 'Ready to Commit' ? 'active' : 'inactive'}`}>{job?.status}</span></div>{job && <><div className="bulk-summary"><span><strong>{job.totalRows}</strong><small>Total rows</small></span><span><strong>{job.validRows}</strong><small>Valid rows</small></span><span><strong>{job.invalidRows}</strong><small>Invalid rows</small></span><span><strong>{job.warnings?.length || 0}</strong><small>Warnings</small></span><span><strong>{job.fileHash}</strong><small>Content hash</small></span></div>{job.errors?.length ? <div className="bulk-errors"><div><Warning /><strong>Resolve validation errors before commit.</strong><button className="button secondary" onClick={downloadErrors}>Download errors</button></div><ul>{job.errors.slice(0, 12).map((error, index) => <li key={`${error.code}-${index}`}>Row {error.row || '—'} · {error.employeeCode || '—'} · <strong>{error.code}</strong> · {error.reason}</li>)}</ul></div> : <div className="bulk-success"><CheckCircle /><span><strong>All rows are valid.</strong> Blank optional cells retain the existing value.</span></div>}<div className="table-card bulk-preview"><table><thead><tr><th>Row</th><th>Employee</th>{selectedFields.map(field => <th key={field}>{field}</th>)}</tr></thead><tbody>{job.rows.map((entry, index) => <tr key={entry.employeeCode}><td>{index + 2}</td><td><code>{entry.employeeCode}</code></td>{selectedFields.map(field => <td key={field}>{entry.values[field] || 'Retain existing'}</td>)}</tr>)}</tbody></table></div></>}{job?.status === 'Ready to Commit' && <div className="bulk-actions"><button className="button secondary" onClick={() => setStep(1)}>Re-upload</button><button className="button primary" onClick={commit}>Commit {job.validRows} rows</button></div>}{job?.status !== 'Ready to Commit' && <div className="bulk-actions"><button className="button secondary" onClick={() => setStep(1)}>Re-upload corrected file</button></div>}</section>}{step === 3 && <section className="bulk-card"><div className="bulk-card-heading"><div><h2>4. Commit result and history</h2><p>The canonical Employee Masterfile was updated once. A second commit of the same job is not available.</p></div><span className="status-pill active">Completed</span></div>{job && <div className="bulk-success"><CheckCircle /><span><strong>{job.committedRows} rows committed.</strong> Audit event recorded with job ID {job.jobId}.</span></div>}<div className="bulk-actions"><button className="button primary" onClick={reset}><Plus /> Start another bulk action</button></div></section>}{history.length > 0 && <section className="bulk-card bulk-history"><div className="bulk-card-heading"><div><h2>Bulk job history</h2><p>Attempts, hashes, validation results and commits are retained per company.</p></div></div><div className="table-card bulk-preview"><table><thead><tr><th>Job</th><th>File</th><th>Operation</th><th>Rows</th><th>Status</th><th>Attempt</th><th>Updated</th></tr></thead><tbody>{history.map(item => <tr key={item.jobId}><td><code>{item.jobId}</code><small>{item.fileHash}</small></td><td>{item.fileName}</td><td>{item.operation}</td><td>{item.committedRows || item.validRows || 0}/{item.totalRows}</td><td><span className={`status-pill ${item.status.toLowerCase().replaceAll(' ', '-')}`}>{item.status}</span></td><td>{item.attemptNo}</td><td>{String(item.committedAt || item.validatedAt || item.uploadedAt || '').replace('T', ' ').slice(0, 16)}</td></tr>)}</tbody></table></div></section>}</div>;
}

// The payroll sections, split over three tabs: Payroll Data (YTD and previous employer), Payroll Items (pay, earnings, deductions, loans, banks)
// and Payroll Entries (the GL entry details and the cost allocation).
const PAYROLL_TABS = {
  'Payroll Data': ['ytd', 'previousEmployer', 'previousPayroll'],
  'Payroll Items': ['basicPay', 'allowances', 'earnings', 'bonuses', 'statutory', 'deductions', 'loans', 'hdmf', 'bankInformation', 'allotment'],
  'Payroll Entries': ['payrollEntry', 'costAllocation'],
};

/** What an employee shows before anything is stored: the HR record for the payroll sections, the demo rows for the rest. */
function defaultSectionRows(hrm, personId, section) {
  if (PAYROLL_SECTIONS.includes(section.key)) {
    const rostered = employeeRoster.find(item => item.code === personId);
    if (ROSTER_SECTIONS.includes(section.key)) return rostered ? masterfileRowsFromRoster(rostered, YTD_AS_OF)[section.key] : [];
    const salary = rostered && (hrm?.salaryInformation || []).find(row => row.employeeId === rostered.employeeId);
    return salary ? masterfileRowsFromHrm(salary, (hrm?.loanInquiries || []).filter(row => row.employeeId === rostered.employeeId), rostered.payroll)[section.key] : [];
  }
  return section.rows.map((row, index) => ({ ...row, id: index + 1 }));
}

function storedSectionRows(store, hrm, personId, section) {
  const stored = store[personId]?.[section.key];
  const rows = Array.isArray(stored) ? stored : defaultSectionRows(hrm, personId, section);
  // Basic Pay: the entry with the latest Effectivity Date is the current one.
  const latest = section.key === 'basicPay' ? rows.reduce((best, row) => (toIsoDate(row.effectiveDate || row.dateCreated) > toIsoDate(best?.effectiveDate || best?.dateCreated) ? row : best), rows[0]) : null;
  return rows.map(row => normalizePayrollRecord(section, row, personId, !latest || row === latest));
}

/* ------------------------------------------------- audit of rates a company formula changed (17 Dec 2026) */

const FORMULA_RATE_AUDIT_KEY = 'atlas-formula-rate-audit-v1';
const FORMULA_RATE_FIELDS = Object.freeze({
  basicPay: [['annualRate', 'Annual Rate'], ['monthlyRate', 'Monthly Rate'], ['dailyRate', 'Daily Rate'], ['hourlyRate', 'Hourly Rate'], ['minuteRate', 'Per Minute Rate']],
  allowances: [['annualRate', 'Annual Rate'], ['monthlyRate', 'Monthly Rate'], ['dailyRate', 'Daily Rate'], ['hourlyRate', 'Hourly Rate'], ['minuteRate', 'Per Minute Rate']],
  loans: [['interest', 'Interest']],
});
const FORMULA_RATE_INPUTS = ['amount', 'payType', 'unitBasis', 'workDays', 'workHours', 'effectiveDate', 'principal', 'interestRate', 'terms', 'startDate', 'payItem', 'name'];

/** What the built-in computation gives for a row, for the "from" side of the first change a formula makes. */
function builtInRates(sectionKey, row) {
  const places = readPayrollRounding().basicPay;
  const fixed = value => roundTo(value, places).toFixed(places);
  if (sectionKey === 'loans') return { interest: String(Math.round(loanInterest({ principal: row.principal, rate: row.interestRate, terms: row.terms }).interest * 100) / 100) };
  const rates = sectionKey === 'basicPay'
    ? basicPayRates({ amount: row.amount, payType: row.payType, workDays: row.workDays, workHours: row.workHours })
    : allowanceRates({ amount: row.amount, unitBasis: row.unitBasis, workDays: row.workDays, workHours: row.workHours });
  return { annualRate: fixed(rates.annualRate), monthlyRate: fixed(rates.monthlyRate), dailyRate: fixed(rates.dailyRate), hourlyRate: fixed(rates.hourlyRate), minuteRate: fixed(rates.minuteRate) };
}

/**
 * The Employee Masterfile works out Basic Pay rates, Variable Allowances rates and loan interest on reading, so a
 * company formula that comes into force (or stops, or is changed) changes them without anyone editing the record.
 * This records each such change once, in the employee's change history (section History) and in Core › Audit Log,
 * as done by System with the formula named. A change the user made to the record itself is not logged here: their
 * own edit is already in the history. In Atlas this runs as a job on each Effectivity Date.
 */
export function syncFormulaRateAudit({ store = readEmployeePayrollStore(), hrm = null, people = null, companyId = readActiveCompanyId() } = {}) {
  let state = {};
  try { state = JSON.parse(localStorage.getItem(FORMULA_RATE_AUDIT_KEY) || '{}') || {}; } catch { state = {}; }
  let roster = people;
  if (!roster) { try { roster = JSON.parse(localStorage.getItem(MASTERFILE_STORAGE_KEY)) || employees; } catch { roster = employees; } }
  let data = hrm;
  if (!data) { try { data = readHrmData(); } catch { data = null; } }
  let logged = 0;
  const sections = sectionDefinitions.filter(section => FORMULA_RATE_FIELDS[section.key]);
  roster.forEach(person => sections.forEach(section => {
    storedSectionRows(store, data, person.id, section).forEach(row => {
      const key = `${companyId}|${person.id}|${section.key}|${row.id}`;
      const fields = FORMULA_RATE_FIELDS[section.key];
      const values = Object.fromEntries(fields.map(([field]) => [field, String(row[field] ?? '')]));
      const input = JSON.stringify(FORMULA_RATE_INPUTS.map(field => row[field] ?? ''));
      const formula = row.ratesFormula || '';
      const previous = state[key];
      const before = previous ? previous.values : formula ? builtInRates(section.key, row) : null;
      state[key] = { input, formula, values };
      if (!before || (previous && previous.input !== input)) return;
      if (previous && previous.formula === formula && fields.every(([field]) => previous.values[field] === values[field])) return;
      const changes = fields.filter(([field]) => String(before[field] ?? '') !== values[field]).map(([field, label]) => ({ field, label, from: String(before[field] ?? ''), to: values[field] }));
      if (!changes.length) return;
      const item = section.key === 'loans' ? row.payItem || 'Loan' : section.key === 'allowances' ? row.name || 'Variable allowance' : `Basic Pay effective ${(iso => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}` : iso))(toIsoDate(row.effectiveDate) || String(row.effectiveDate || ''))}`.trim();
      const reason = formula ? `Company formula in force: ${formula}.` : 'The company formula no longer applies; the built-in computation is used again.';
      logEmployeeChange({ employeeId: person.id, section: section.key, action: 'Recomputed', item, reason, changes, actor: 'System' });
      appendAuditEvent({
        companyId, actor: 'System', employeeCode: person.id, microservice: 'Core', module: 'Employee Masterfile', action: 'RecomputedByFormula',
        entityType: section.title, entityId: `${person.id} · ${item}`,
        summary: `${person.name || person.id}: ${section.title} ${changes.map(change => `${change.label} ${change.from} → ${change.to}`).join(', ')}. ${reason}`,
        before: Object.fromEntries(changes.map(change => [change.label, change.from])), after: Object.fromEntries(changes.map(change => [change.label, change.to])),
      });
      logged += 1;
    });
  }));
  try { localStorage.setItem(FORMULA_RATE_AUDIT_KEY, JSON.stringify(state)); } catch { /* preview quota */ }
  return logged;
}

function ytdContextFor(store, hrm, personId) {
  const ytdSection = sectionDefinitions.find(item => item.key === 'ytd');
  const latestYtd = [...storedSectionRows(store, hrm, personId, ytdSection)].sort((a, b) => String(b.year).localeCompare(String(a.year)))[0] || {};
  return { ytdNonTaxableBonus: Number(latestYtd.nonTaxableBonus || 0), ytdDeMinimis: Number(latestYtd.deMinimis || 0), ytdYear: latestYtd.year };
}

/** The Basic Pay record in force today, as a one-row list: none when every record is future-dated. */
function currentBasicPay(rows, today = new Date()) {
  const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const effective = rows.filter(row => { const at = toIsoDate(row.effectiveDate); return at && at <= todayIso; })
    .sort((a, b) => toIsoDate(a.effectiveDate).localeCompare(toIsoDate(b.effectiveDate)));
  return effective.length ? [effective[effective.length - 1]] : [];
}

/**
 * The employee's own Payroll Items, read-only, for the Employee's View 201 File in HRM.
 * The rows are the ones P&A Admin and Client Admin keep in the Employee Masterfile (same store, same rules);
 * there is no Add, Edit, Delete, Upload or Export, and only the signed-in employee's code is ever read.
 */
export function OwnPayrollItems({ employeeCode }) {
  const [store] = useState(() => readEmployeePayrollStore());
  const [hrm] = useState(() => { try { return readHrmData(); } catch { return null; } });
  if (!employeeCode) return <p className="hrm-modal-message">No employee record is linked to this account.</p>;
  const context = ytdContextFor(store, hrm, employeeCode);
  const sections = sectionDefinitions.filter(section => PAYROLL_TABS['Payroll Items'].includes(section.key));
  return <div className="own-payroll-items">{sections.map(section => {
    const rows = recalculateSection(section, storedSectionRows(store, hrm, employeeCode, section), context);
    // Basic Pay: only the record in force today (the latest Effectivity Date on or before today). Future-dated and earlier records are not shown.
    const sorted = section.key === 'basicPay' ? currentBasicPay(rows) : rows;
    return <section key={section.key} className="own-payroll-section">
      <h3>{section.title}</h3>
      {sorted.length ? <div className="table-card"><table><thead><tr>{section.columns.map(([key, label]) => <th key={key}>{label}</th>)}</tr></thead>
        <tbody>{sorted.map((row, index) => <tr key={row.id ?? index}>{section.columns.map(([key]) => <td key={key}>{String(formatCell(key, row[key]) ?? '')}</td>)}</tr>)}</tbody></table></div>
        : <p className="muted">{rows.length ? `No ${section.title} is in force today.` : `No ${section.title} has been added to your record.`}</p>}
    </section>;
  })}</div>;
}

export function EmployeeMasterfile({ onBack, onNavigate, notify, company, companies, onSelectCompany }) {
  // Each employee's payroll entries are kept under the employee's code; the payroll transaction reads them from there.
  const [store, setStore] = useState(() => readEmployeePayrollStore());
  const [hrm] = useState(() => { try { return readHrmData(); } catch { return null; } });
  const ytdContextOf = person => ytdContextFor(store, hrm, person.id);
  const rowsFor = (person, section) => recalculateSection(section, storedSectionRows(store, hrm, person.id, section), ytdContextOf(person));
  const [employeeList, setEmployeeList] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MASTERFILE_STORAGE_KEY)) || employees; } catch { return employees; }
  });
  const [module, setModule] = useState('employees');
  const [detailOpen, setDetailOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('Personal Details');
  const [employeeId, setEmployeeId] = useState(employees[0].id);
  const [employeePicker, setEmployeePicker] = useState(false);
  const [exportMenu, setExportMenu] = useState(false);
  const [customExport, setCustomExport] = useState(false);
  useEffect(() => writeEmployeePayrollStore(store), [store]);
  // 17 Dec 2026: rates a company formula changed (Basic Pay, Variable Allowances, loan interest) go to the history and Audit Log.
  useEffect(() => { try { syncFormulaRateAudit({ store, hrm, people: employeeList, companyId: company?.companyId || readActiveCompanyId() }); } catch { /* the audit never blocks the screen */ } }, [store, employeeList, company?.companyId]);
  // Saving also refreshes the employee list the configuration and policy screens pick from.
  useEffect(() => { localStorage.setItem(MASTERFILE_STORAGE_KEY, JSON.stringify(employeeList)); refreshEmployeeDirectory(employeeList); }, [employeeList]);
  const employee = useMemo(() => employeeList.find(item => item.id === employeeId) || employeeList[0] || employees[0], [employeeId, employeeList]);
  // Saving Loans also notes the approved loans known now (loansSeen), so payroll still collects a loan approved later
  // while a loan removed here stays removed.
  const knownLoanRefs = () => { const rostered = employeeRoster.find(item => item.code === employee.id); return (hrm?.loanInquiries || []).filter(row => rostered && row.employeeId === rostered.employeeId).flatMap(row => [row.transactionNumber, row.id]).filter(Boolean).map(String); };
  const updateRows = (key, rows) => setStore(previous => ({ ...previous, [employee.id]: { ...(previous[employee.id] || {}), [key]: rows, ...(key === 'loans' ? { loansSeen: [...new Set([...(previous[employee.id]?.loansSeen || []), ...knownLoanRefs()])] } : {}) } }));
  // YTD utilisation the ceiling rules consume (§10.1). The latest recorded
  // year is what the current payroll year draws its remaining threshold from.
  const payrollContext = ytdContextOf(employee);
  const runExport = (keys, format) => { if (exportEmployeeData(Object.fromEntries(sectionDefinitions.map(section => [section.key, section.key === 'earnings' ? [...rowsFor(employee, section), ...generatedEarningRows(employee.id)] : rowsFor(employee, section)])), keys, format, employee.name)) notify({ type: 'success', message: 'Employee payroll export prepared.' }); setCustomExport(false); setExportMenu(false); };
  const selectEmployee = item => { setEmployeeId(item.id); setActiveTab('Personal Details'); setDetailOpen(true); };
  const tabs = ['Personal Details', 'Employee Record', 'Benefits', 'Time Off', 'Payroll Items', 'Payroll Data', 'Payroll Entries', 'Contacts', 'Leaves', 'Documents', 'Custom Fields'];

  return <div className="app-shell employee-screen">
    <BrandRail onHome={onBack} onCore={onBack} onHrm={() => onNavigate?.('hrm')} onTime={() => onNavigate?.('timekeeping')} onPayroll={() => onNavigate?.('payroll')} onSettings={() => onNavigate?.('settings')} active="core" /><EmployeeSidebar onBack={onBack} module={module} setModule={setModule} closeDetail={() => setDetailOpen(false)} />
    <main className="employee-main"><Topbar company={company} companies={companies} onSelectCompany={onSelectCompany} /><div className="employee-page">
      {module === 'bulk' ? <BulkActions employees={employeeList} setEmployees={setEmployeeList} notify={notify} /> : module === 'accounts' ? <AccountSettings notify={notify} /> : module === 'configuration' ? <MasterfileConfiguration notify={notify} definitions={MASTERFILE_FIELD_DEFINITIONS} /> : !detailOpen ? <EmployeeDirectory employees={employeeList} setEmployees={setEmployeeList} onSelect={selectEmployee} notify={notify} /> : <>
        <button className="inline-back" onClick={() => setDetailOpen(false)}>← Employee Information</button>
        <p className="breadcrumb">Employee Information / {employee.name}</p>
        <section className="employee-hero"><div className="employee-photo">{employee.initials}</div><div><div className="employee-title-row"><h1>{employee.name} <span>[{employee.id}]</span></h1><button onClick={() => setEmployeePicker(!employeePicker)}><PencilSimple /></button></div><p>{employee.role} | {employee.location}</p><small>Hire date: {employee.hireDate || '2024-05-30'}</small><span className="employee-active">ACTIVE</span></div>
          {employeePicker && <div className="employee-picker"><div><MagnifyingGlass /><input placeholder="Search employee" /></div>{employeeList.map(item => <button key={item.id} onClick={() => { setEmployeeId(item.id); setEmployeePicker(false); }}><span>{item.initials}</span><div><strong>{item.name}</strong><small>{item.id}</small></div>{item.id === employeeId && <CheckCircle weight="fill" />}</button>)}</div>}
        </section>
        <nav className="employee-tabs">{tabs.map(tab => <button key={tab} className={tab === activeTab ? 'active' : ''} onClick={() => setActiveTab(tab)}>{tab}</button>)}</nav>
        {activeTab === 'Personal Details' && <PersonalDetails employee={employee} notify={notify} />}
        {activeTab === 'Employee Record' && <EmployeeRecord employee={employee} notify={notify} />}
        {activeTab === 'Benefits' && <Benefits employee={employee} notify={notify} />}
        {activeTab === 'Time Off' && <TimeOff employee={employee} notify={notify} />}
        {activeTab === 'Contacts' && <Contacts employee={employee} notify={notify} />}
        {activeTab === 'Leaves' && <Leaves employee={employee} notify={notify} />}
        {activeTab === 'Documents' && <Documents employee={employee} notify={notify} />}
        {activeTab === 'Custom Fields' && <CustomFields employee={employee} notify={notify} fieldNames={referenceValues('custom-fields')} />}
        {PAYROLL_TABS[activeTab] && <>
          <section className="employee-data-stack">{sectionDefinitions.filter(section => PAYROLL_TABS[activeTab].includes(section.key)).map((section, index) => <EmployeeSection key={section.key} section={section} employee={employee} rows={rowsFor(employee, section)} setRows={rows => updateRows(section.key, rows)} notify={notify} context={payrollContext} onOpenBulk={() => { setModule('bulk'); setDetailOpen(false); }} initiallyOpen={index < 4 || ['loans', 'allowances', 'previousPayroll', 'costAllocation'].includes(section.key)} />)}</section>
        </>}
      </>}
    </div></main>
  </div>;
}

/** Exposed so the test-case generator reads the same section forms and rules the screen uses. */
export { sectionDefinitions, normalizePayrollRecord, recalculateSection, isRequired };
