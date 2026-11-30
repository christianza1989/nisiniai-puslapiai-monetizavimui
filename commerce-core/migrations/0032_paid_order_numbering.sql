-- Issued numbers must survive retries, refunds and changes to numbering policy.
CREATE TABLE paid_order_numbering (
 store_id TEXT PRIMARY KEY REFERENCES order_number_counters(store_id)
);
CREATE TABLE order_number_legacy_refs (
 store_id TEXT NOT NULL, order_id TEXT NOT NULL, number INTEGER NOT NULL CHECK(number>0),
 PRIMARY KEY(store_id,order_id), UNIQUE(store_id,number),
 FOREIGN KEY(store_id,order_id) REFERENCES orders(store_id,id)
);

-- Migrate one store atomically when its owner opts in.
CREATE TRIGGER activate_paid_order_numbering AFTER INSERT ON paid_order_numbering BEGIN
 UPDATE order_number_counters SET last_number=MAX(last_number,COALESCE((
   SELECT MAX(public_number) FROM orders WHERE store_id=NEW.store_id),0))
 WHERE store_id=NEW.store_id;
 INSERT OR IGNORE INTO order_number_legacy_refs(store_id,order_id,number)
 SELECT store_id,id,public_number FROM orders WHERE store_id=NEW.store_id
 AND payment_state IN ('pending','failed') AND public_number IS NOT NULL;
 UPDATE orders SET public_number=NULL WHERE store_id=NEW.store_id
 AND payment_state IN ('pending','failed') AND public_number IS NOT NULL;
 INSERT INTO order_number_legacy_refs(store_id,order_id,number)
 SELECT o.store_id,o.id,c.last_number+ROW_NUMBER() OVER(ORDER BY o.created_at,o.id)
 FROM orders o JOIN order_number_counters c ON c.store_id=o.store_id
 WHERE o.store_id=NEW.store_id AND o.payment_state IN ('paid','partially_refunded','refunded')
 AND o.public_number IS NULL AND NOT EXISTS(SELECT 1 FROM order_number_legacy_refs r WHERE r.store_id=o.store_id AND r.order_id=o.id);
 UPDATE orders SET public_number=(SELECT number FROM order_number_legacy_refs r
   WHERE r.store_id=orders.store_id AND r.order_id=orders.id)
 WHERE store_id=NEW.store_id AND public_number IS NULL AND payment_state IN ('paid','partially_refunded','refunded');
 UPDATE order_number_counters SET last_number=MAX(last_number,COALESCE((
   SELECT MAX(number) FROM order_number_legacy_refs WHERE store_id=NEW.store_id),0))
 WHERE store_id=NEW.store_id;
END;

DROP TRIGGER assign_order_public_number;
CREATE TRIGGER assign_order_public_number AFTER INSERT ON orders
WHEN NEW.public_number IS NULL AND EXISTS(SELECT 1 FROM order_number_counters WHERE store_id=NEW.store_id)
 AND (NEW.payment_state='paid' OR NOT EXISTS(SELECT 1 FROM paid_order_numbering WHERE store_id=NEW.store_id))
BEGIN
 UPDATE order_number_counters SET last_number=last_number+1 WHERE store_id=NEW.store_id;
 UPDATE orders SET public_number=(SELECT last_number FROM order_number_counters WHERE store_id=NEW.store_id)
 WHERE store_id=NEW.store_id AND id=NEW.id;
END;
CREATE TRIGGER assign_paid_order_public_number AFTER UPDATE OF payment_state ON orders
WHEN NEW.payment_state='paid' AND NEW.public_number IS NULL
 AND EXISTS(SELECT 1 FROM paid_order_numbering WHERE store_id=NEW.store_id)
BEGIN
 UPDATE order_number_counters SET last_number=last_number+1 WHERE store_id=NEW.store_id
 AND NOT EXISTS(SELECT 1 FROM order_number_legacy_refs WHERE store_id=NEW.store_id AND order_id=NEW.id);
 UPDATE orders SET public_number=COALESCE(
   (SELECT number FROM order_number_legacy_refs WHERE store_id=NEW.store_id AND order_id=NEW.id),
   (SELECT last_number FROM order_number_counters WHERE store_id=NEW.store_id))
 WHERE store_id=NEW.store_id AND id=NEW.id AND public_number IS NULL;
END;
