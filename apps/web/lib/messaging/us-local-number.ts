/** US local inventory and older owned-number readbacks must both exclude NANP toll-free service codes. */
export function isPotentialUsLocalNumber(phone: string | undefined): boolean {
  return (
    typeof phone === "string" &&
    /^\+1[2-9]\d{9}$/.test(phone) &&
    !/^\+18(?:00|33|44|55|66|77|88)/.test(phone)
  );
}

export function isOwnedUsLocalNumber(number: {
  phoneNumber: string;
  countryCode: string | null;
  numberType: string | null;
}) {
  return (
    isPotentialUsLocalNumber(number.phoneNumber) &&
    number.countryCode === "US" &&
    (number.numberType === "local" || number.numberType === "longcode")
  );
}
