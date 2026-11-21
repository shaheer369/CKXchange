'use strict';

// Read-only diagnostic: never updates users, transactions, ledger entries, or indexes.
require('dotenv').config();
const { MongoClient } = require('mongodb');

const uri = String(process.env.MONGODB_URI || '').trim();
const dbName = String(process.env.MONGODB_DB || 'ckxchange').trim();
if (!uri) {
  console.error('Set MONGODB_URI and MONGODB_DB before running this read-only audit.');
  process.exit(2);
}

function safeInteger(value) {
  const number = Number(value ?? 0);
  return Number.isSafeInteger(number) ? number : null;
}

(async () => {
  const client = new MongoClient(uri, {
    appName: 'CKXchange-ledger-readonly-audit',
    readPreference: 'primary',
    serverSelectionTimeoutMS: Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS || 15000)
  });
  try {
    await client.connect();
    const db = client.db(dbName);
    await db.command({ ping: 1 }, { readPreference: 'primary' });

    const [users, ledgerTotals] = await Promise.all([
      db.collection('users').find({}, {
        projection: { _id: 1, email: 1, status: 1, available_usdt_micro: 1, reserved_usdt_micro: 1 }
      }).toArray(),
      db.collection('ledger').aggregate([
        { $group: {
          _id: '$user_id',
          available: { $sum: { $ifNull: ['$available_delta_micro', 0] } },
          reserved: { $sum: { $ifNull: ['$reserved_delta_micro', 0] } },
          entries: { $sum: 1 }
        } }
      ], { readPreference: 'primary' }).toArray()
    ]);

    const totalsByUser = new Map(ledgerTotals.map(row => [String(row._id), row]));
    const balanceMismatches = [];
    const knownUserIds = new Set(users.map(user => String(user._id)));
    const orphanLedgerUsers = ledgerTotals.filter(row => !knownUserIds.has(String(row._id))).map(row => ({ userId: row._id, ledgerEntries: row.entries }));
    for (const user of users) {
      const ledger = totalsByUser.get(String(user._id)) || { available: 0, reserved: 0, entries: 0 };
      const actualAvailable = safeInteger(user.available_usdt_micro);
      const actualReserved = safeInteger(user.reserved_usdt_micro);
      const ledgerAvailable = safeInteger(ledger.available);
      const ledgerReserved = safeInteger(ledger.reserved);
      if ([actualAvailable, actualReserved, ledgerAvailable, ledgerReserved].some(value => value === null)) {
        balanceMismatches.push({ userId: user._id, email: user.email, issue: 'UNSAFE_OR_NON_INTEGER_BALANCE', ledgerEntries: ledger.entries });
        continue;
      }
      if (actualAvailable !== ledgerAvailable || actualReserved !== ledgerReserved) {
        balanceMismatches.push({
          userId: user._id, email: user.email, status: user.status,
          availableDifferenceMicro: actualAvailable - ledgerAvailable,
          reservedDifferenceMicro: actualReserved - ledgerReserved,
          ledgerEntries: ledger.entries,
          note: ledger.entries === 0 ? 'May contain a legacy opening balance not represented in the ledger.' : 'Investigate; do not auto-correct.'
        });
      }
    }

    const transactionIssues = [];
    const transactionCursor = db.collection('transactions').aggregate([
      { $match: { type: { $in: ['deposit', 'payout'] } } },
      { $lookup: { from: 'ledger', localField: '_id', foreignField: 'transaction_id', as: 'entries' } },
      { $project: { _id: 1, user_id: 1, type: 1, status: 1, usdt_micro: 1, credited_usdt_micro: 1, entries: 1 } }
    ], { readPreference: 'primary', allowDiskUse: true });

    for await (const txn of transactionCursor) {
      const entries = Array.isArray(txn.entries) ? txn.entries : [];
      const byType = new Map(entries.map(entry => [entry.entry_type, entry]));
      const expectedAmount = safeInteger(txn.type === 'deposit' ? (txn.credited_usdt_micro ?? txn.usdt_micro) : txn.usdt_micro);
      const missing = [];
      const invalid = [];
      const check = (entryType, expectedAvailable, expectedReserved) => {
        const entry = byType.get(entryType);
        if (!entry) { missing.push(entryType); return; }
        if (safeInteger(entry.available_delta_micro) !== expectedAvailable || safeInteger(entry.reserved_delta_micro) !== expectedReserved) {
          invalid.push(entryType);
        }
      };
      if (expectedAmount === null || expectedAmount <= 0) {
        invalid.push('TRANSACTION_AMOUNT');
      } else if (txn.type === 'deposit') {
        if (txn.status === 'success') check('deposit_credit', expectedAmount, 0);
        else if (byType.has('deposit_credit')) invalid.push('UNEXPECTED_DEPOSIT_CREDIT');
      } else {
        check('payout_reserve', -expectedAmount, expectedAmount);
        if (txn.status === 'success') check('payout_paid', 0, -expectedAmount);
        else if (['rejected', 'failed'].includes(txn.status)) check('payout_release', expectedAmount, -expectedAmount);
        else if (byType.has('payout_paid') || byType.has('payout_release')) invalid.push('UNEXPECTED_PAYOUT_TERMINAL_ENTRY');
      }
      if (missing.length || invalid.length) transactionIssues.push({ transactionId: txn._id, type: txn.type, status: txn.status, missingLedgerEntries: missing, invalidEntries: invalid });
    }

    const summary = {
      database: dbName,
      mode: 'READ_ONLY',
      usersChecked: users.length,
      ledgerUsers: ledgerTotals.length,
      balanceMismatches: balanceMismatches.length,
      transactionsChecked: await db.collection('transactions').countDocuments({ type: { $in: ['deposit', 'payout'] } }),
      transactionLedgerIssues: transactionIssues.length,
      orphanLedgerUsers: orphanLedgerUsers.length,
      result: balanceMismatches.length || transactionIssues.length || orphanLedgerUsers.length ? 'REVIEW_REQUIRED' : 'NO_MISMATCHES_FOUND'
    };
    console.log('\nCKXchange read-only ledger reconciliation');
    console.log(JSON.stringify(summary, null, 2));
    if (balanceMismatches.length) {
      console.log('\nBalance differences (first 100):');
      console.log(JSON.stringify(balanceMismatches.slice(0, 100), null, 2));
    }
    if (orphanLedgerUsers.length) {
      console.log('\nLedger entries with no retained user record (first 100):');
      console.log(JSON.stringify(orphanLedgerUsers.slice(0, 100), null, 2));
    }
    if (transactionIssues.length) {
      console.log('\nTransaction/ledger differences (first 100):');
      console.log(JSON.stringify(transactionIssues.slice(0, 100), null, 2));
    }
    console.log('\nNo database records or indexes were modified. Historic opening balances may need documented baseline entries; this tool never creates or repairs them. Run during a quiet reconciliation window because new transactions can change balances while a report is being produced.');
    if (summary.result !== 'NO_MISMATCHES_FOUND') process.exitCode = 1;
  } finally {
    await client.close();
  }
})().catch(error => {
  console.error('Read-only ledger audit failed:', error?.message || error);
  process.exitCode = 1;
});
