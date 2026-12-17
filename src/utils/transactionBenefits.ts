type BenefitTransactionLike = {
  type?: string | null;
  requestId?: string | null;
  description?: string | null;
};

export function isBenefitTransaction(transaction: BenefitTransactionLike) {
  return transaction.type === "수입" && Boolean(transaction.requestId?.startsWith("BENEFIT_"));
}

export function isPreDiscountBenefitTransaction(transaction: BenefitTransactionLike) {
  return (
    isBenefitTransaction(transaction) && Boolean(transaction.description?.trim().endsWith("선할인"))
  );
}

/** 카드값 결제 이체를 "완납 처리"할 때 함께 저장되는 청구할인 거래의 requestId 접두어 */
export const CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX = "BENEFIT_CARDPAY_";

export function isCardPaymentDiscountTransaction(transaction: BenefitTransactionLike) {
  return (
    isBenefitTransaction(transaction) &&
    Boolean(transaction.requestId?.startsWith(CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX))
  );
}

export function getBenefitTransactionTitle(transaction: BenefitTransactionLike) {
  if (isCardPaymentDiscountTransaction(transaction)) return "카드 청구할인";
  return isPreDiscountBenefitTransaction(transaction) ? "선할인 혜택" : "캐시백·포인트 혜택";
}

export function getBenefitTransactionMeta(transaction: BenefitTransactionLike) {
  if (isCardPaymentDiscountTransaction(transaction)) {
    return "카드값 결제 완납 처리 · 수입 합계 제외";
  }
  return isPreDiscountBenefitTransaction(transaction)
    ? "충전 선할인 혜택 · 수입 합계 제외"
    : "캐시백·포인트 혜택 · 수입 합계 제외";
}
