import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  isBenefitTransaction,
  isCardPaymentDiscountTransaction,
  normalizeCardPaymentDiscountAmount
} from "../worker/domain/benefit.js";
import { buildCardBillBreakdown } from "../src/utils/cardBilling.ts";

const worker = {
  ...(await import("../worker/d1/transactions.js")),
  ...(await import("../worker/d1/dashboard.js"))
};

// 카드값 결제 이체의 청구할인(완납 처리)을 실제 Worker 코드와 SQLite로 확인합니다.
function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of [
    "0000_schema.sql",
    "0001_request_id_unique_indexes.sql",
    "0002_classification.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  sqlite.exec(`INSERT INTO households(household_id,name) VALUES ('HH_MAIN','Test');
    INSERT INTO members(member_id,household_id,display_name) VALUES ('MEM_A','HH_MAIN','A');
    INSERT INTO accounts(account_id,household_id,name,account_type,sub_type) VALUES ('BANK','HH_MAIN','생활비 통장','자산','통장');
    INSERT INTO accounts(account_id,household_id,name,account_type,sub_type) VALUES ('BANK2','HH_MAIN','비상금 통장','자산','통장');
    INSERT INTO accounts(account_id,household_id,name,account_type,sub_type,billing_cutoff_day,payment_day,payment_account_id)
      VALUES ('CARD','HH_MAIN','생활비 카드','부채','신용카드',31,14,'BANK');
    INSERT INTO categories(category_id,household_id,type,name) VALUES ('EXP','HH_MAIN','지출','식비');
    INSERT INTO categories(category_id,household_id,type,name) VALUES ('PAY','HH_MAIN','이체','카드값 결제');
    INSERT INTO categories(category_id,household_id,type,name) VALUES ('MOVE','HH_MAIN','이체','계좌이동');
    INSERT INTO transactions(transaction_id,household_id,request_id,date,type,category_id,amount,from_account_id,payment_method_id,spending_target,billing_month,updated_at)
      VALUES ('SPEND','HH_MAIN','SPEND_REQ','2026-11-20','지출','EXP',412300,'CARD','CARD','공동','2026-12','2026-11-20T00:00:00.000Z');`);
  const DB = {
    prepare(sql) {
      return {
        sql,
        values: [],
        bind(...values) {
          return { ...this, values };
        },
        async all() {
          return { results: sqlite.prepare(this.sql).all(...this.values) };
        },
        async first() {
          return sqlite.prepare(this.sql).get(...this.values) || null;
        },
        async run() {
          return { success: true, meta: sqlite.prepare(this.sql).run(...this.values) };
        }
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map(statement => ({
          success: true,
          results: sqlite.prepare(statement.sql).all(...statement.values)
        }));
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  return { sqlite, DB };
}

const session = { name: "A" };
const mutate = (env, path, body) => worker.mbD1HandleTransactionMutation(path, body, session, env);

function payCard(env, extra = {}) {
  return mutate(env, "/api/transactions", {
    requestId: "PAY_REQ",
    date: "2026-12-14",
    type: "이체",
    categoryId: "PAY",
    amount: 397300,
    fromAccountId: "BANK",
    toAccountId: "CARD",
    billingMonth: "2026-12",
    description: "생활비 카드 2026-12 카드값 결제",
    ...extra
  });
}

function version(env, transactionId) {
  const row = env.sqlite
    .prepare("SELECT updated_at FROM transactions WHERE transaction_id=?")
    .get(transactionId);
  return row?.updated_at ? Date.parse(row.updated_at) : null;
}

function update(env, transactionId, body) {
  return mutate(env, "/api/transactions/update", {
    transactionId,
    expectedUpdatedAtMs: version(env, transactionId),
    ...body
  });
}

function discountRow(env) {
  return env.sqlite
    .prepare(
      "SELECT transaction_id,request_id,type,amount,to_account_id,group_id,billing_month,deleted_at,description FROM transactions WHERE request_id LIKE 'BENEFIT_CARDPAY_%'"
    )
    .get();
}

function cardBalance(env) {
  const row = env.sqlite
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN to_account_id='CARD' THEN amount ELSE 0 END),0)
       - COALESCE(SUM(CASE WHEN from_account_id='CARD' THEN amount ELSE 0 END),0) AS balance
       FROM transactions WHERE deleted_at IS NULL`
    )
    .get();
  return row.balance;
}

async function cardBill(env) {
  const dashboard = await worker.mbD1BuildDashboard(env, "2026-12");
  return dashboard.cards.find(card => card.accountId === "CARD");
}

test("청구할인 금액 입력값을 검증한다", () => {
  assert.deepEqual(normalizeCardPaymentDiscountAmount(undefined), {
    provided: false,
    amount: 0,
    error: ""
  });
  assert.equal(normalizeCardPaymentDiscountAmount(null).amount, 0);
  assert.equal(normalizeCardPaymentDiscountAmount(15000).amount, 15000);
  assert.ok(normalizeCardPaymentDiscountAmount(-1).error);
  assert.ok(normalizeCardPaymentDiscountAmount(1.5).error);
  assert.ok(normalizeCardPaymentDiscountAmount("abc").error);
});

test("청구할인 거래는 혜택 거래로 구분된다", () => {
  const tx = { type: "수입", requestId: "BENEFIT_CARDPAY_PAY_REQ" };
  assert.equal(isBenefitTransaction(tx), true);
  assert.equal(isCardPaymentDiscountTransaction(tx), true);
  assert.equal(
    isCardPaymentDiscountTransaction({ type: "수입", requestId: "BENEFIT_RULE_1_REQ" }),
    false
  );
});

test("완납 처리하면 카드 부채와 남은 결제액이 0원이 된다", async () => {
  const env = database();
  try {
    const before = await cardBill(env);
    assert.equal(before.estimatedRemaining, 412300);

    await payCard(env, { cardPaymentDiscountAmount: 15000 });
    const discount = discountRow(env);
    assert.equal(discount.type, "수입");
    assert.equal(discount.amount, 15000);
    assert.equal(discount.to_account_id, "CARD");
    assert.equal(discount.billing_month, "2026-12");
    assert.equal(discount.description, "생활비 카드 청구할인");
    const payment = env.sqlite
      .prepare("SELECT group_id,amount FROM transactions WHERE request_id='PAY_REQ'")
      .get();
    assert.equal(payment.amount, 397300);
    assert.equal(discount.group_id, payment.group_id);

    assert.equal(cardBalance(env), 0);
    const after = await cardBill(env);
    assert.equal(after.payments, 412300);
    assert.equal(after.estimatedRemaining, 0);

    const dashboard = await worker.mbD1BuildDashboard(env, "2026-12");
    assert.equal(dashboard.summary.liabilities, 0);
  } finally {
    env.sqlite.close();
  }
});

test("체크를 끄면 지금처럼 차액이 카드값으로 남는다", async () => {
  const env = database();
  try {
    await payCard(env);
    assert.equal(discountRow(env), undefined);
    assert.equal(cardBalance(env), -15000);
    assert.equal((await cardBill(env)).estimatedRemaining, 15000);
  } finally {
    env.sqlite.close();
  }
});

test("이체를 고치거나 지우면 청구할인도 함께 따라간다", async () => {
  const env = database();
  try {
    const created = await payCard(env, { cardPaymentDiscountAmount: 15000 });
    const paymentId = created.transaction.transactionId;

    // 금액만 고쳐도 청구할인은 유지됩니다.
    await update(env, paymentId, { amount: 400000 });
    assert.equal(discountRow(env).amount, 15000);
    assert.equal(discountRow(env).deleted_at, null);

    // 날짜를 바꾸면 청구할인 날짜도 같이 바뀝니다.
    await update(env, paymentId, { date: "2026-12-15" });
    assert.equal(
      env.sqlite
        .prepare("SELECT date FROM transactions WHERE transaction_id=?")
        .get(discountRow(env).transaction_id).date,
      "2026-12-15"
    );

    await update(env, paymentId, { cardPaymentDiscountAmount: 12300 });
    assert.equal(discountRow(env).amount, 12300);
    assert.equal(cardBalance(env), 0);

    await update(env, paymentId, { cardPaymentDiscountAmount: 0 });
    assert.ok(discountRow(env).deleted_at);

    await update(env, paymentId, { cardPaymentDiscountAmount: 15000 });
    assert.equal(discountRow(env).deleted_at, null);
    assert.equal(discountRow(env).amount, 15000);
    assert.equal(
      env.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM transactions WHERE request_id LIKE 'BENEFIT_CARDPAY_%'"
        )
        .get().count,
      1
    );

    await mutate(env, "/api/transactions/delete", {
      transactionId: paymentId,
      expectedUpdatedAtMs: version(env, paymentId)
    });
    assert.ok(discountRow(env).deleted_at);

    await mutate(env, "/api/transactions/restore", { transactionId: paymentId });
    assert.equal(discountRow(env).deleted_at, null);
  } finally {
    env.sqlite.close();
  }
});

test("받는 계좌가 신용카드가 아니게 바뀌면 청구할인을 지운다", async () => {
  const env = database();
  try {
    const created = await payCard(env, { cardPaymentDiscountAmount: 15000 });
    await update(env, created.transaction.transactionId, {
      categoryId: "MOVE",
      toAccountId: "BANK2",
      billingMonth: ""
    });
    assert.ok(discountRow(env).deleted_at);
  } finally {
    env.sqlite.close();
  }
});

test("지난 카드값 이체도 나중에 완납 처리할 수 있다", async () => {
  const env = database();
  try {
    const created = await payCard(env);
    const paymentId = created.transaction.transactionId;
    assert.equal(cardBalance(env), -15000);

    await update(env, paymentId, { cardPaymentDiscountAmount: 15000 });
    const payment = env.sqlite
      .prepare("SELECT group_id FROM transactions WHERE transaction_id=?")
      .get(paymentId);
    assert.ok(payment.group_id);
    assert.equal(discountRow(env).group_id, payment.group_id);
    assert.equal(discountRow(env).request_id, "BENEFIT_CARDPAY_PAY_REQ");
    assert.equal(cardBalance(env), 0);
  } finally {
    env.sqlite.close();
  }
});

test("신용카드가 아닌 이체에는 청구할인을 넣을 수 없다", async () => {
  const env = database();
  try {
    await assert.rejects(
      mutate(env, "/api/transactions", {
        requestId: "MOVE_REQ",
        date: "2026-12-14",
        type: "이체",
        categoryId: "MOVE",
        amount: 10000,
        fromAccountId: "BANK",
        toAccountId: "BANK2",
        cardPaymentDiscountAmount: 500
      }),
      /신용카드/
    );
    assert.equal(
      env.sqlite
        .prepare("SELECT COUNT(*) AS count FROM transactions WHERE request_id='MOVE_REQ'")
        .get().count,
      0
    );
  } finally {
    env.sqlite.close();
  }
});

test("카드 청구 상세에서 청구할인이 결제와 함께 이번 청구에 잡힌다", () => {
  const base = {
    categoryId: null,
    category: "",
    fromAccountId: null,
    fromAccount: null,
    toAccount: null,
    paymentMethod: null,
    paymentMethodId: null,
    spendingTarget: null,
    description: "",
    memo: "",
    billingOverride: null,
    billingMonth: null,
    groupId: null,
    requestId: null,
    reversalOf: null,
    toAccountId: null
  };
  const breakdown = buildCardBillBreakdown(
    [
      {
        ...base,
        transactionId: "S",
        date: "2026-11-20",
        type: "지출",
        amount: 412300,
        paymentMethodId: "CARD",
        billingMonth: "2026-12"
      },
      {
        ...base,
        transactionId: "P",
        date: "2026-12-14",
        type: "이체",
        amount: 397300,
        toAccountId: "CARD",
        billingMonth: "2026-12",
        groupId: "G"
      },
      // 청구월 정보가 지워졌어도 같은 그룹의 결제 청구월을 따릅니다.
      {
        ...base,
        transactionId: "D",
        date: "2027-01-02",
        type: "수입",
        amount: 15000,
        toAccountId: "CARD",
        groupId: "G",
        requestId: "BENEFIT_CARDPAY_PAY_REQ"
      }
    ],
    { accountId: "CARD", billingCutoffDay: 31, paymentDay: 14 },
    "2026-12"
  );
  assert.equal(breakdown.usageTotal, 412300);
  assert.equal(breakdown.paymentTotal, 412300);
  assert.deepEqual(breakdown.payments.map(item => item.transaction.transactionId).sort(), [
    "D",
    "P"
  ]);
});
