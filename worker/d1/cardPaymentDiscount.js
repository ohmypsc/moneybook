// 카드값 결제 이체의 청구할인(완납 처리) 혜택 거래 생성·수정·삭제
import {
  cardPaymentDiscountRequestId,
  CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX
} from "../domain/benefit.js";
import { mbD1BenefitCategory } from "./benefits.js";
import {
  MB_D1_HOUSEHOLD_ID,
  mbD1Fail,
  mbD1First,
  mbD1Id,
  mbD1InsertChange,
  mbD1MemberIdByName,
  mbD1Number,
  mbD1Text
} from "./core.js";
import { mbD1AccountById } from "./records.js";

export async function mbD1FindCardPaymentDiscount(env, groupId) {
  if (!mbD1Text(groupId)) return null;
  return mbD1First(
    env,
    `SELECT transaction_id,request_id,version,deleted_at,date,amount,to_account_id,billing_month
     FROM transactions
     WHERE household_id=? AND group_id=? AND request_id LIKE ?
     ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END, updated_at DESC
     LIMIT 1`,
    [MB_D1_HOUSEHOLD_ID, groupId, `${CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX}%`]
  );
}

async function mbD1CardPaymentTarget(env, model) {
  if (model.type !== "이체" || !model.toAccountId) return null;
  const card = await mbD1AccountById(env, model.toAccountId, true);
  return card && card.subType === "신용카드" ? card : null;
}

/**
 * 카드값 결제 이체(model)에 맞춰 청구할인 거래를 만들거나 고치거나 지우는 문장을 돌려줍니다.
 * amount가 0이면 기존 청구할인을 지웁니다. 바뀐 것이 없으면 빈 배열입니다.
 */
export async function mbD1CardPaymentDiscountStatements(
  env,
  { model, originalRequestId, existing, amount, explicit, actor, session, now }
) {
  const card = await mbD1CardPaymentTarget(env, model);
  if (!card && amount > 0 && explicit) {
    mbD1Fail(
      "CARD_PAYMENT_DISCOUNT_NOT_ALLOWED",
      "청구할인은 신용카드로 보내는 카드값 결제 이체에만 기록할 수 있습니다."
    );
  }
  const targetAmount = card ? amount : 0;
  const active = existing && !existing.deleted_at ? existing : null;

  if (targetAmount <= 0) {
    if (!active) return [];
    const nextVersion = mbD1Number(active.version, 1) + 1;
    return [
      env.DB.prepare(
        "UPDATE transactions SET deleted_at=?,deleted_by=?,updated_at=?,updated_by=?,version=? WHERE household_id=? AND transaction_id=?"
      ).bind(now, actor, now, actor, nextVersion, MB_D1_HOUSEHOLD_ID, active.transaction_id),
      await mbD1InsertChange(
        env,
        "transaction",
        active.transaction_id,
        "deleted",
        nextVersion,
        session,
        { automaticBenefit: true, cardPaymentDiscount: true }
      )
    ];
  }

  if (!model.groupId)
    mbD1Fail("CARD_PAYMENT_DISCOUNT_GROUP_MISSING", "청구할인 연결 정보가 없습니다.");
  const billingMonth = model.billingMonth || null;
  const requestId = cardPaymentDiscountRequestId(originalRequestId);
  const description = `${card.displayName} 청구할인`;

  if (
    active &&
    mbD1Number(active.amount) === targetAmount &&
    mbD1Text(active.date) === model.date &&
    mbD1Text(active.to_account_id) === model.toAccountId &&
    (mbD1Text(active.billing_month) || null) === billingMonth
  ) {
    return [];
  }

  const category = await mbD1BenefitCategory(env);
  if (!category?.category_id) {
    mbD1Fail("BENEFIT_CATEGORY_MISSING", "수입 카테고리 '캐시백/할인혜택'이 필요합니다.");
  }

  if (existing) {
    const nextVersion = mbD1Number(existing.version, 1) + 1;
    return [
      env.DB.prepare(
        `UPDATE transactions
         SET request_id=?,date=?,type='수입',category_id=?,amount=?,from_account_id=NULL,to_account_id=?,payment_method_id=NULL,
             spending_target=NULL,spender_member_id=NULL,description=?,memo=NULL,billing_month_override=?,billing_month=?,
             group_id=?,reversal_of=NULL,version=?,updated_at=?,updated_by=?,deleted_at=NULL,deleted_by=NULL
         WHERE household_id=? AND transaction_id=?`
      ).bind(
        requestId,
        model.date,
        category.category_id,
        targetAmount,
        model.toAccountId,
        description,
        billingMonth,
        billingMonth,
        model.groupId,
        nextVersion,
        now,
        actor,
        MB_D1_HOUSEHOLD_ID,
        existing.transaction_id
      ),
      await mbD1InsertChange(
        env,
        "transaction",
        existing.transaction_id,
        existing.deleted_at ? "restored" : "updated",
        nextVersion,
        session,
        { automaticBenefit: true, cardPaymentDiscount: true, amount: targetAmount }
      )
    ];
  }

  const transactionId = mbD1Id("TX");
  const enteredBy = await mbD1MemberIdByName(env, actor);
  return [
    env.DB.prepare(
      `INSERT INTO transactions (
        transaction_id,household_id,request_id,date,type,category_id,amount,
        from_account_id,to_account_id,payment_method_id,spending_target,spender_member_id,
        entered_by_member_id,description,memo,billing_month_override,billing_month,group_id,reversal_of,
        version,created_at,updated_at,created_by,updated_by
      ) VALUES (?,?,?,?,'수입',?,?,NULL,?,NULL,NULL,NULL,?,?,NULL,?,?,?,NULL,1,?,?,?,?)`
    ).bind(
      transactionId,
      MB_D1_HOUSEHOLD_ID,
      requestId,
      model.date,
      category.category_id,
      targetAmount,
      model.toAccountId,
      enteredBy,
      description,
      billingMonth,
      billingMonth,
      model.groupId,
      now,
      now,
      actor,
      actor
    ),
    await mbD1InsertChange(env, "transaction", transactionId, "created", 1, session, {
      date: model.date,
      type: "수입",
      amount: targetAmount,
      automaticBenefit: true,
      cardPaymentDiscount: true
    })
  ];
}
