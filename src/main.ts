#!/usr/bin/env node
/**
 * Earnings Alerts - Main Entry Point
 *
 * Checks for upcoming earnings reports and sends email alerts.
 *
 * Features:
 * - Feature 18: CLI with --check-trading-day, --dry-run, --verbose
 * - Feature 19: Daily check orchestration
 * - Feature 27: Holdings priority - integrates holdings from email
 */

import { Command } from 'commander';
import * as dotenv from 'dotenv';
import { format } from 'date-fns';

// Load environment variables
dotenv.config();

/**
 * Format a Date as YYYY-MM-DD in America/New_York. Used for dedup keys and
 * trading-day comparisons against report dates from the earnings sheet
 * (which are ET-anchored). Stable across runner timezone (GHA = UTC).
 * date-fns format(d, 'yyyy-MM-dd') uses runner-local TZ and would drift.
 */
function formatNYDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

// Import modules
import { isTradingDay } from './calendar';
import { getHoldingsFromEmail } from './holdings-email';
import { getWatchlistTickers, getEarningsReports } from './sheets';
import { findDueAlerts, filterUnsentAlerts, markAlertSent } from './alerts';
import { sendAlertEmail, formatAlertEmail, getRecipients, AlertSections } from './email';
import { CliOptions, EarningsReport, AlertDue } from './types';
import { tradingDaysUntil, getNextTradingDay } from './calendar';

// ============================================================================
// CLI Setup (Feature 18)
// ============================================================================

const program = new Command();

program
  .name('earnings-alerts')
  .description('Email alerts for upcoming company earnings report dates')
  .version('1.0.0')
  .option('--check-trading-day', 'Only run on trading days (skip weekends/holidays)', false)
  .option('--dry-run', 'Show what would be sent without actually sending', false)
  .option('-v, --verbose', 'Verbose output', false);

program.parse();

const rawOptions = program.opts();
const options: CliOptions = {
  checkTradingDay: rawOptions.checkTradingDay,
  dryRun: rawOptions.dryRun,
  verbose: rawOptions.verbose,
};

// ============================================================================
// Logging Helpers
// ============================================================================

function log(message: string): void {
  console.log(message);
}

function logVerbose(message: string): void {
  if (options.verbose) {
    console.log(`[VERBOSE] ${message}`);
  }
}

function logStep(step: number, message: string): void {
  console.log(`\n[Step ${step}] ${message}`);
}

function logSuccess(message: string): void {
  console.log(`[SUCCESS] ${message}`);
}

function logInfo(message: string): void {
  console.log(`[INFO] ${message}`);
}

function logError(message: string): void {
  console.error(`[ERROR] ${message}`);
}

// ============================================================================
// Daily Check Orchestration (Feature 19, updated with Feature 27)
// ============================================================================

async function runDailyCheck(): Promise<void> {
  const today = new Date();
  const todayStr = formatNYDate(today);
  const todayDisplay = format(today, 'EEEE, MMMM d, yyyy');

  log('========================================');
  log('Earnings Alerts - Daily Check');
  log('========================================');
  log(`Date: ${todayDisplay}`);

  if (options.dryRun) {
    log('\n*** DRY RUN MODE - No emails will be sent ***');
  }

  if (options.verbose) {
    logVerbose(`Options: ${JSON.stringify(options)}`);
  }

  // -------------------------------------------------------------------------
  // Step 1: Check if trading day (if flag set)
  // -------------------------------------------------------------------------
  if (options.checkTradingDay) {
    logStep(1, 'Checking if today is a trading day...');

    if (!isTradingDay(today)) {
      logInfo(`${todayStr} is not a trading day. Exiting.`);
      return;
    }

    logSuccess(`${todayStr} is a trading day. Continuing.`);
  } else {
    logStep(1, 'Skipping trading day check (--check-trading-day not set)');
  }

  // -------------------------------------------------------------------------
  // Step 2: Get holdings from email (Feature 27)
  // -------------------------------------------------------------------------
  logStep(2, 'Getting holdings from email...');

  let holdingsTickers: string[] = [];
  try {
    holdingsTickers = await getHoldingsFromEmail();
    logSuccess(`Found ${holdingsTickers.length} holdings`);

    if (options.verbose && holdingsTickers.length > 0) {
      logVerbose(`Holdings: ${holdingsTickers.slice(0, 10).join(', ')}${holdingsTickers.length > 10 ? '...' : ''}`);
    }
  } catch (error: any) {
    logError(`Failed to get holdings from email: ${error.message}`);
    logInfo('Continuing without holdings data...');
  }

  // -------------------------------------------------------------------------
  // Step 3: Get watchlist tickers from sheet (Feature 27)
  // -------------------------------------------------------------------------
  logStep(3, 'Getting watchlist tickers...');

  let watchlistTickers: string[] = [];
  try {
    watchlistTickers = await getWatchlistTickers();
    logSuccess(`Found ${watchlistTickers.length} watchlist tickers`);

    if (options.verbose && watchlistTickers.length > 0) {
      logVerbose(`Watchlist: ${watchlistTickers.slice(0, 10).join(', ')}${watchlistTickers.length > 10 ? '...' : ''}`);
    }
  } catch (error: any) {
    logError(`Failed to get watchlist: ${error.message}`);
    logInfo('Continuing without watchlist filter...');
  }

  // Combine tickers for filtering (holdings always included)
  const allTickersOfInterest = new Set([...holdingsTickers, ...watchlistTickers]);
  logInfo(`Total tickers of interest: ${allTickersOfInterest.size}`);

  // -------------------------------------------------------------------------
  // Step 4: Read Google Sheet (all earnings reports)
  // -------------------------------------------------------------------------
  logStep(4, 'Reading earnings data from Google Sheet...');

  let reports;
  try {
    reports = await getEarningsReports();
    logSuccess(`Loaded ${reports.length} earnings reports`);

    if (options.verbose && reports.length > 0) {
      logVerbose('Sample reports:');
      reports.slice(0, 3).forEach((r) => {
        logVerbose(`  ${r.ticker} - ${r.company} - ${format(r.reportDate, 'yyyy-MM-dd')} (${r.timeOfDay})`);
      });
      if (reports.length > 3) {
        logVerbose(`  ... and ${reports.length - 3} more`);
      }
    }
  } catch (error: any) {
    logError(`Failed to read Google Sheet: ${error.message}`);
    throw error;
  }

  if (reports.length === 0) {
    logInfo('No earnings reports found in sheet. Nothing to do.');
    return;
  }

  // Filter earnings reports to only tickers of interest (Feature 27)
  const filteredReports =
    allTickersOfInterest.size > 0
      ? reports.filter((r) => allTickersOfInterest.has(r.ticker.toUpperCase()))
      : reports;

  logInfo(`Filtered to ${filteredReports.length} reports matching holdings/watchlist`);

  // -------------------------------------------------------------------------
  // Step 5: Calculate alerts for all 5 sections
  // -------------------------------------------------------------------------
  logStep(5, 'Calculating alerts for all sections...');

  const holdingsSet = new Set(holdingsTickers.map((t) => t.toUpperCase()));
  // todayStr already defined at top of function
  const day1 = getNextTradingDay(today);
  const day1Str = formatNYDate(day1);
  const day2 = getNextTradingDay(day1);
  const day2Str = formatNYDate(day2);
  const day3 = getNextTradingDay(day2);
  const day3Str = formatNYDate(day3);
  const day4 = getNextTradingDay(day3);
  const day4Str = formatNYDate(day4);
  const day5 = getNextTradingDay(day4);
  const day5Str = formatNYDate(day5);

  // Helper to create AlertDue from report
  function createAlertDue(report: EarningsReport): AlertDue {
    const daysUntil = tradingDaysUntil(today, report.reportDate);
    return {
      report,
      alertDate: today,
      reportDateFormatted: format(report.reportDate, 'EEE, MMM d'),
      daysUntilReport: daysUntil,
    };
  }

  // Helper to get report date string, compared against todayStr / day1Str /
  // etc (formatNYDate-rendered instants). A report date is a calendar date
  // with no time: sheets.ts parseDate builds it at runner-local midnight, so
  // render it in the runner's zone, the zone it was parsed in. Rendering it
  // in America/New_York on a UTC runner (GHA) gave the previous day and put
  // every report one day early in the sections (bug from f53682a, 2026-05-08).
  function getReportDateStr(report: EarningsReport): string {
    return format(report.reportDate, 'yyyy-MM-dd');
  }

  // Separate reports into holdings vs watchlist
  const holdingsReports = filteredReports.filter((r) => holdingsSet.has(r.ticker.toUpperCase()));
  const watchlistReports = filteredReports.filter((r) => !holdingsSet.has(r.ticker.toUpperCase()));

  // Treat 'unknown' time as premarket (safer: alert earlier rather than miss)
  const isPremarket = (r: EarningsReport) => r.timeOfDay === 'premarket' || r.timeOfDay === 'unknown';

  // Section 1: Holdings - Pre-market today
  const holdingsPremarket = holdingsReports
    .filter((r) => getReportDateStr(r) === todayStr && isPremarket(r))
    .map(createAlertDue);

  // Section 2: Holdings - Before next open (post-market today + pre-market tomorrow)
  const holdingsBeforeNextOpen = holdingsReports
    .filter((r) => {
      const dateStr = getReportDateStr(r);
      // Post-market today
      if (dateStr === todayStr && r.timeOfDay === 'postmarket') return true;
      // Pre-market (or unknown) tomorrow (day 1)
      if (dateStr === day1Str && isPremarket(r)) return true;
      return false;
    })
    .map(createAlertDue);

  // Section 3: Holdings - 2-5 days out (post-market day1 through pre-market day5)
  const holdingsUpcoming = holdingsReports
    .filter((r) => {
      const dateStr = getReportDateStr(r);
      // Post-market day 1
      if (dateStr === day1Str && r.timeOfDay === 'postmarket') return true;
      // Day 2-4: both pre and post market
      if ([day2Str, day3Str, day4Str].includes(dateStr)) return true;
      // Day 5: pre-market (or unknown) only
      if (dateStr === day5Str && isPremarket(r)) return true;
      return false;
    })
    .map(createAlertDue);

  // Section 4: Watchlist - Pre-market today
  const watchlistPremarket = watchlistReports
    .filter((r) => getReportDateStr(r) === todayStr && isPremarket(r))
    .map(createAlertDue);

  // Section 5: Watchlist - Next 2 days (post-market today through pre-market day2)
  const watchlistUpcoming = watchlistReports
    .filter((r) => {
      const dateStr = getReportDateStr(r);
      // Post-market today
      if (dateStr === todayStr && r.timeOfDay === 'postmarket') return true;
      // Day 1: both pre and post market
      if (dateStr === day1Str) return true;
      // Day 2: pre-market (or unknown) only
      if (dateStr === day2Str && isPremarket(r)) return true;
      return false;
    })
    .map(createAlertDue);

  logSuccess(`Holdings: pre-mkt=${holdingsPremarket.length}, before-next-open=${holdingsBeforeNextOpen.length}, upcoming=${holdingsUpcoming.length}`);
  logSuccess(`Watchlist: pre-mkt=${watchlistPremarket.length}, upcoming=${watchlistUpcoming.length}`);

  if (options.verbose) {
    if (holdingsPremarket.length > 0) {
      logVerbose('Holdings - Pre-market:');
      holdingsPremarket.forEach((alert) => {
        logVerbose(`  ${alert.report.ticker} - ${alert.reportDateFormatted} (${alert.report.timeOfDay})`);
      });
    }
    if (holdingsBeforeNextOpen.length > 0) {
      logVerbose('Holdings - Before Next Open:');
      holdingsBeforeNextOpen.forEach((alert) => {
        logVerbose(`  ${alert.report.ticker} - ${alert.reportDateFormatted} (${alert.report.timeOfDay})`);
      });
    }
    if (holdingsUpcoming.length > 0) {
      logVerbose('Holdings - 2-5 Days:');
      holdingsUpcoming.forEach((alert) => {
        logVerbose(`  ${alert.report.ticker} - ${alert.reportDateFormatted} (${alert.report.timeOfDay})`);
      });
    }
    if (watchlistPremarket.length > 0) {
      logVerbose('Watchlist - Pre-market:');
      watchlistPremarket.forEach((alert) => {
        logVerbose(`  ${alert.report.ticker} - ${alert.reportDateFormatted} (${alert.report.timeOfDay})`);
      });
    }
    if (watchlistUpcoming.length > 0) {
      logVerbose('Watchlist - Next 2 Days:');
      watchlistUpcoming.forEach((alert) => {
        logVerbose(`  ${alert.report.ticker} - ${alert.reportDateFormatted} (${alert.report.timeOfDay})`);
      });
    }
  }

  // Check if there's anything to send
  const totalAlerts = holdingsPremarket.length + holdingsBeforeNextOpen.length +
                      holdingsUpcoming.length + watchlistPremarket.length + watchlistUpcoming.length;

  if (totalAlerts === 0) {
    logInfo('No alerts in any section. Nothing to send.');
    return;
  }

  // -------------------------------------------------------------------------
  // Step 6: Send email (or dry-run)
  // -------------------------------------------------------------------------
  logStep(6, options.dryRun ? 'Preparing email (dry run)...' : 'Sending email...');

  const alertSections: AlertSections = {
    holdingsPremarket,
    holdingsBeforeNextOpen,
    holdingsUpcoming,
    watchlistPremarket,
    watchlistUpcoming,
  };

  // Show email preview in verbose mode or dry run
  if (options.verbose || options.dryRun) {
    const { subject } = formatAlertEmail(alertSections);
    log(`\n  Subject: ${subject}`);
    log(`  Recipients: ${getRecipients().join(', ') || '(none configured)'}`);
    log(`  Holdings pre-mkt: ${holdingsPremarket.length}`);
    log(`  Holdings before next open: ${holdingsBeforeNextOpen.length}`);
    log(`  Holdings upcoming: ${holdingsUpcoming.length}`);
    log(`  Watchlist pre-mkt: ${watchlistPremarket.length}`);
    log(`  Watchlist upcoming: ${watchlistUpcoming.length}`);
  }

  let emailSent: boolean;
  try {
    emailSent = await sendAlertEmail(alertSections, options.dryRun);

    if (options.dryRun) {
      logSuccess('Dry run complete. Email would have been sent.');
    } else if (emailSent) {
      logSuccess('Email sent successfully!');
    } else {
      logError('Email was not sent (see errors above)');
    }
  } catch (error: any) {
    logError(`Failed to send email: ${error.message}`);
    throw error;
  }

  // -------------------------------------------------------------------------
  // Step 7: Mark urgent alerts as sent (skip in dry-run mode)
  // -------------------------------------------------------------------------
  const urgentAlerts = [...holdingsPremarket, ...holdingsBeforeNextOpen, ...watchlistPremarket];
  if (!options.dryRun && emailSent && urgentAlerts.length > 0) {
    logStep(7, 'Marking urgent alerts as sent...');

    for (const alert of urgentAlerts) {
      markAlertSent(alert.report.ticker, alert.report.reportDate);
      logVerbose(`Marked as sent: ${alert.report.ticker}`);
    }

    logSuccess(`Marked ${urgentAlerts.length} urgent alert(s) as sent`);
  } else if (options.dryRun) {
    logStep(7, 'Skipping mark-as-sent (dry run mode)');
  }

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  log('\n========================================');
  log('Summary');
  log('========================================');
  log(`Holdings tickers: ${holdingsTickers.length}`);
  log(`Watchlist tickers: ${watchlistTickers.length}`);
  log(`Total reports in sheet: ${reports.length}`);
  log(`Filtered reports (of interest): ${filteredReports.length}`);
  log('');
  log(`Holdings - Pre-market: ${holdingsPremarket.length}`);
  log(`Holdings - Before Next Open: ${holdingsBeforeNextOpen.length}`);
  log(`Holdings - 2-5 Days: ${holdingsUpcoming.length}`);
  log(`Watchlist - Pre-market: ${watchlistPremarket.length}`);
  log(`Watchlist - Next 2 Days: ${watchlistUpcoming.length}`);
  log('========================================');
}

// ============================================================================
// Main Entry Point
// ============================================================================

async function main(): Promise<void> {
  try {
    await runDailyCheck();
  } catch (error: any) {
    logError(error.message || 'Unknown error occurred');
    if (options.verbose && error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  }
}

main();
