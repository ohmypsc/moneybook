function text(value) {
  return String(value ?? "").trim();
}

export function isBenefitTransaction(transaction) {
  const requestId = text(transaction?.requestId ?? transaction?.request_id);

  return text(transaction?.type) === "수입" && requestId.startsWith("BENEFIT_");
}

export function isPreDiscountBenefitTransaction(transaction) {
  const description = text(transaction?.description);

  return isBenefitTransaction(transaction) && description.endsWith("선할인");
}

// 카드값 결제 이체에 붙는 청구할인(완납 처리) 혜택 거래
export const CARD_PAYMENT_DISCOUNT_RULE_ID = "CARDPAY";
export const CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX = `BENEFIT_${CARD_PAYMENT_DISCOUNT_RULE_ID}_`;

export function cardPaymentDiscountRequestId(originalRequestId) {
  return `${CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX}${text(originalRequestId)}`;
}

export function isCardPaymentDiscountTransaction(transaction) {
  const requestId = text(transaction?.requestId ?? transaction?.request_id);

  return (
    isBenefitTransaction(transaction) && requestId.startsWith(CARD_PAYMENT_DISCOUNT_REQUEST_PREFIX)
  );
}

/**
 * 요청 본문의 청구할인 금액을 읽습니다.
 * undefined면 "보내지 않음", null·빈 값은 0원(청구할인 없음)으로 봅니다.
 */
export function normalizeCardPaymentDiscountAmount(value) {
  if (value === undefined) return { provided: false, amount: 0, error: "" };
  if (value === null || value === "") return { provided: true, amount: 0, error: "" };
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isInteger(amount)) {
    return { provided: true, amount: 0, error: "청구할인 금액은 0 이상의 정수여야 합니다." };
  }
  return { provided: true, amount, error: "" };
}
