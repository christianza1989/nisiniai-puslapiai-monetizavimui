import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrationStatements } from '../src/migrations.mjs';

test('payment-time numbers survive retries, refunds, rollback and activation with legacy attempts', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE stores(id TEXT PRIMARY KEY);
    CREATE TABLE orders(store_id TEXT,id TEXT,payment_state TEXT,created_at INTEGER,PRIMARY KEY(store_id,id));`);
  const source = (name) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
  for (const statement of migrationStatements(source('0030_reviews.sql')).slice(0, 4))
    db.exec(statement);
  db.exec("INSERT INTO stores VALUES('lt'),('other')");
  const add = (id, status, store = 'lt') =>
    db
      .prepare('INSERT INTO orders(store_id,id,payment_state,created_at) VALUES(?,?,?,1)')
      .run(store, id, status);
  const number = (id, store = 'lt') =>
    db.prepare('SELECT public_number n FROM orders WHERE store_id=? AND id=?').get(store, id).n;
  const pay = (id) =>
    db.prepare("UPDATE orders SET payment_state='paid' WHERE store_id='lt' AND id=?").run(id);
  add('old-paid', 'paid');
  db.exec("INSERT INTO order_number_counters VALUES('lt',100),('other',900)");
  add('old-open', 'pending');
  add('issued', 'paid');
  const migration = source('0032_paid_order_numbering.sql');
  for (const statement of migrationStatements(migration)) db.exec(statement);
  db.exec("INSERT INTO paid_order_numbering VALUES('lt')");
  assert.equal(number('old-open'), null);
  assert.equal(number('issued'), 102);
  assert.equal(number('old-paid'), 103);
  add('new-open', 'pending');
  add('failed', 'failed');
  add('later', 'pending');
  add('other-open', 'pending', 'other');
  assert.equal(number('new-open'), null);
  assert.equal(number('failed'), null);
  assert.equal(number('other-open', 'other'), 901);
  pay('later');
  assert.equal(number('later'), 104);
  pay('old-open');
  assert.equal(number('old-open'), 101);
  db.exec('BEGIN');
  pay('new-open');
  db.exec('ROLLBACK');
  assert.equal(number('new-open'), null);
  pay('new-open');
  pay('new-open');
  db.exec("UPDATE orders SET payment_state='refunded' WHERE id='new-open'");
  assert.equal(number('new-open'), 105);
  add('paid-on-insert', 'paid');
  assert.equal(number('paid-on-insert'), 106);
  db.exec("INSERT OR IGNORE INTO paid_order_numbering VALUES('lt')");
  assert.equal(
    db.prepare("SELECT last_number n FROM order_number_counters WHERE store_id='lt'").get().n,
    106,
  );
  db.close();
});
