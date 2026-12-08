import { db } from "./firebase"
import { collection, addDoc, getDocs, deleteDoc, doc, query, where, Timestamp } from "firebase/firestore"

// Money received from a customer against their credit balance.
// A "short" payment is an amount the customer still owes that was missed earlier:
// it is stored with a negative amount, so it adds to the customer's balance.
export type CustomerPaymentType = "payment" | "short"

export interface CustomerPayment {
  id: string
  customerId: string
  customerName: string
  amount: number // negative for short payments
  type?: CustomerPaymentType // missing on older payments (= "payment")
  note?: string
  date: Timestamp
  userId: string
  userName: string
  createdAt: Timestamp
}

export async function addCustomerPayment(
  data: { customerId: string; customerName: string; amount: number; note?: string; date: Date; type?: CustomerPaymentType },
  userId: string,
  userName: string,
): Promise<string> {
  if (!db) {
    throw new Error("Database is not available. Please check your Firebase configuration and restart the dev server.")
  }
  const type: CustomerPaymentType = data.type || "payment"
  // Enter a positive amount for both types; a short payment is saved as negative
  const value = Math.abs(data.amount)
  if (!(value > 0)) {
    throw new Error("Amount must be greater than 0")
  }
  const docRef = await addDoc(collection(db, "customerPayments"), {
    customerId: data.customerId,
    customerName: data.customerName,
    amount: type === "short" ? -value : value,
    type,
    note: data.note?.trim() || "",
    date: Timestamp.fromDate(data.date),
    userId,
    userName,
    createdAt: Timestamp.now(),
  })
  return docRef.id
}

export const isShortPayment = (payment: Pick<CustomerPayment, "type" | "amount">) =>
  payment.type === "short" || payment.amount < 0

export async function deleteCustomerPayment(paymentId: string): Promise<void> {
  if (!db) {
    throw new Error("Database is not available. Please check your Firebase configuration and restart the dev server.")
  }
  await deleteDoc(doc(db, "customerPayments", paymentId))
}

export async function getCustomerPayments(userId: string): Promise<CustomerPayment[]> {
  if (!db) return []
  const snapshot = await getDocs(query(collection(db, "customerPayments"), where("userId", "==", userId)))
  return snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as CustomerPayment)
}
