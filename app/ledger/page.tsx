"use client"

import { Suspense, useEffect, useMemo, useState } from "react"
import { useSearchParams } from "next/navigation"
import { auth } from "@/lib/firebase"
import { onAuthStateChanged } from "firebase/auth"
import { Navbar } from "@/components/navbar"
import { FilterSelect } from "@/components/filter-select"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { DateFilter, getThisMonthRange, type DatePreset } from "@/components/date-filter"
import { ReceivePaymentDialog } from "@/components/receive-payment-dialog"
import { getCustomers, type Customer } from "@/lib/customers"
import { getSales, type Sale } from "@/lib/sales"
import {
  getCustomerPayments,
  deleteCustomerPayment,
  type CustomerPayment,
  type CustomerPaymentType,
} from "@/lib/customer-payments"
import { buildLedger, getCustomerBalances, type LedgerEntry } from "@/lib/ledger"
import {
  confirmStaffPayment,
  deleteStaffPayment,
  getAdminStaffPayments,
  isPendingPayment,
  type StaffPayment,
} from "@/lib/staff-ledger"
import { toast } from "sonner"
import jsPDF from "jspdf"
import autoTable from "jspdf-autotable"

const rs = (value: number) => (value < 0 ? `-RS ${Math.abs(value).toFixed(2)}` : `RS ${value.toFixed(2)}`)
// Whole numbers as-is, older fractional box counts to 2 decimals
const boxCount = (value: number) => (Number.isInteger(value) ? value.toString() : value.toFixed(2))
const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`

function LedgerContent() {
  const searchParams = useSearchParams()
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [sales, setSales] = useState<Sale[]>([])
  const [payments, setPayments] = useState<CustomerPayment[]>([])
  const [staffPayments, setStaffPayments] = useState<StaffPayment[]>([])
  const [loading, setLoading] = useState(true)
  const [customerFilter, setCustomerFilter] = useState(searchParams.get("customer") || "all")
  const [dateFilter, setDateFilter] = useState<{ start: Date | null; end: Date | null }>(getThisMonthRange)
  const [paymentDialogType, setPaymentDialogType] = useState<CustomerPaymentType | null>(null)

  useEffect(() => {
    if (!auth) return
    const unsubscribe = onAuthStateChanged(auth, (user) => setCurrentUserId(user ? user.uid : null))
    return () => unsubscribe()
  }, [])

  useEffect(() => {
    if (currentUserId) fetchData()
  }, [currentUserId])

  const fetchData = async () => {
    if (!currentUserId) return
    try {
      setLoading(true)
      const [customerList, saleList, paymentList, staffPaymentList] = await Promise.all([
        getCustomers(currentUserId),
        getSales(currentUserId),
        getCustomerPayments(currentUserId),
        getAdminStaffPayments(currentUserId),
      ])
      setCustomers(customerList)
      setSales(saleList)
      setPayments(paymentList)
      setStaffPayments(staffPaymentList)
    } catch (err: any) {
      console.error("Error loading ledger:", err)
      toast.error(err.message || "Failed to load ledger")
    } finally {
      setLoading(false)
    }
  }

  const ledger = useMemo(() => buildLedger(sales, payments, staffPayments), [sales, payments, staffPayments])
  // Cash returns from staff waiting for the admin to confirm (any date)
  const pendingStaffPayments = useMemo(
    () => staffPayments.filter(isPendingPayment).sort((a, b) => a.date.toMillis() - b.date.toMillis()),
    [staffPayments]
  )
  const balances = useMemo(() => getCustomerBalances(sales, payments), [sales, payments])

  const filteredEntries = useMemo(
    () =>
      ledger.filter((entry) => {
        if (customerFilter !== "all" && entry.customerId !== customerFilter) return false
        if (dateFilter.start && dateFilter.end) {
          return entry.date >= dateFilter.start && entry.date <= dateFilter.end
        }
        return true
      }),
    [ledger, customerFilter, dateFilter]
  )

  // Newest day first; entries within a day in time order
  const days = useMemo(() => {
    const groups: { key: string; date: Date; entries: LedgerEntry[] }[] = []
    const byKey: Record<string, (typeof groups)[number]> = {}
    for (const entry of filteredEntries) {
      const key = dayKey(entry.date)
      if (!byKey[key]) {
        byKey[key] = { key, date: entry.date, entries: [] }
        groups.push(byKey[key])
      }
      byKey[key].entries.push(entry)
    }
    return groups.reverse()
  }, [filteredEntries])

  const sum = (entries: LedgerEntry[], field: "cash" | "credit" | "paymentReceived" | "staffCash" | "total" | "boxes") =>
    entries.reduce((total, entry) => total + entry[field], 0)

  // Opening balance = everything owed before the period starts; closing = opening + credit - payments in the period
  const customerSummary = useMemo(() => {
    const rows: Record<
      string,
      { customerId: string; customerName: string; opening: number; boxes: number; cash: number; credit: number; received: number; closing: number }
    > = {}
    for (const entry of ledger) {
      if (entry.kind === "staffCash") continue
      if (customerFilter !== "all" && entry.customerId !== customerFilter) continue
      if (dateFilter.end && entry.date > dateFilter.end) continue
      const row = (rows[entry.customerId] ||= {
        customerId: entry.customerId,
        customerName: customers.find((c) => c.id === entry.customerId)?.name || entry.customerName,
        opening: 0,
        boxes: 0,
        cash: 0,
        credit: 0,
        received: 0,
        closing: 0,
      })
      if (dateFilter.start && entry.date < dateFilter.start) {
        row.opening += entry.credit - entry.paymentReceived
      } else {
        row.boxes += entry.boxes
        row.cash += entry.cash
        row.credit += entry.credit
        row.received += entry.paymentReceived
      }
    }
    const list = Object.values(rows)
      .map((row) => ({ ...row, closing: row.opening + row.credit - row.received }))
      .filter((row) => row.opening || row.cash || row.credit || row.received || row.closing)
      .sort((a, b) => a.customerName.localeCompare(b.customerName))
    const totals = list.reduce(
      (t, row) => ({
        opening: t.opening + row.opening,
        boxes: t.boxes + row.boxes,
        cash: t.cash + row.cash,
        credit: t.credit + row.credit,
        received: t.received + row.received,
        closing: t.closing + row.closing,
      }),
      { opening: 0, boxes: 0, cash: 0, credit: 0, received: 0, closing: 0 }
    )
    return { rows: list, totals }
  }, [ledger, customers, customerFilter, dateFilter])

  const staffCashTotal = sum(filteredEntries, "staffCash")

  const balanceColor = (value: number) => (value > 0 ? "text-red-600" : value < 0 ? "text-green-600" : "text-primary")

  const handleDeletePayment = async (entry: LedgerEntry) => {
    const label = entry.kind === "short" ? "short payment" : "payment"
    if (!confirm(`Delete ${label} of ${rs(Math.abs(entry.paymentReceived))} for ${entry.customerName}?`)) return
    try {
      await deleteCustomerPayment(entry.id.replace(/^payment-/, ""))
      toast.success(entry.kind === "short" ? "Short payment deleted" : "Payment deleted")
      await fetchData()
    } catch (err: any) {
      toast.error(err.message || "Failed to delete payment")
    }
  }

  const handleConfirmStaffPayment = async (payment: StaffPayment) => {
    try {
      await confirmStaffPayment(payment.id)
      toast.success(`Confirmed ${rs(payment.amount)} received from ${payment.staffName}`)
      await fetchData()
    } catch (err: any) {
      toast.error(err.message || "Failed to confirm")
    }
  }

  const handleDeleteStaffPayment = async (paymentId: string, message: string, done: string) => {
    if (!confirm(message)) return
    try {
      await deleteStaffPayment(paymentId)
      toast.success(done)
      await fetchData()
    } catch (err: any) {
      toast.error(err.message || "Failed to delete")
    }
  }

  const exportLedgerToPDF = () => {
    const doc = new jsPDF({ orientation: "landscape" })
    const pageWidth = doc.internal.pageSize.getWidth()
    const customerName =
      customerFilter === "all" ? "All Customers" : customers.find((c) => c.id === customerFilter)?.name || "Unknown"

    doc.setFontSize(18)
    doc.text("Customer Ledger", pageWidth / 2, 16, { align: "center" })
    doc.setFontSize(10)
    doc.text(`Customer: ${customerName}`, 14, 26)
    doc.text(
      dateFilter.start && dateFilter.end
        ? `Period: ${dateFilter.start.toLocaleDateString()} - ${dateFilter.end.toLocaleDateString()}`
        : "Period: All dates",
      14,
      31
    )
    doc.text(`Generated: ${new Date().toLocaleString()}`, 14, 36)
    doc.setFontSize(11)
    doc.text(`Opening Balance: ${rs(customerSummary.totals.opening)}`, pageWidth - 14, 26, { align: "right" })
    doc.text(`Closing Balance: ${rs(customerSummary.totals.closing)}`, pageWidth - 14, 32, { align: "right" })
    if (staffCashTotal) doc.text(`Cash from Staff: ${rs(staffCashTotal)}`, pageWidth - 14, 38, { align: "right" })

    // One row per entry, with a bold total row after each day
    const body: string[][] = []
    const dayTotalRows = new Set<number>()
    for (const day of days) {
      for (const entry of day.entries) {
        body.push([
          entry.date.toLocaleDateString(),
          entry.date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
          entry.customerName,
          entry.reference,
          entry.details,
          entry.kind === "sale" ? boxCount(entry.boxes) : "-",
          entry.kind === "sale" ? rs(entry.total) : "-",
          entry.cash ? rs(entry.cash) : "-",
          entry.credit ? rs(entry.credit) : "-",
          entry.paymentReceived ? rs(entry.paymentReceived) : "-",
          entry.staffCash ? rs(entry.staffCash) : "-",
          entry.kind === "staffCash" ? "-" : rs(entry.balance),
        ])
      }
      dayTotalRows.add(body.length)
      body.push([
        `${day.date.toLocaleDateString()} total`,
        "",
        "",
        "",
        "",
        boxCount(sum(day.entries, "boxes")),
        rs(sum(day.entries, "total")),
        rs(sum(day.entries, "cash")),
        rs(sum(day.entries, "credit")),
        rs(sum(day.entries, "paymentReceived")),
        rs(sum(day.entries, "staffCash")),
        "",
      ])
    }

    autoTable(doc, {
      startY: 42,
      head: [["Date", "Time", "Customer / Staff", "Entry", "Details", "Boxes", "Sale Total", "Cash", "Credit", "Received", "From Staff", "Balance"]],
      body,
      theme: "grid",
      styles: { fontSize: 8, cellPadding: 2 },
      headStyles: { fillColor: [13, 58, 74], textColor: 255 },
      columnStyles: {
        0: { cellWidth: 22 },
        1: { cellWidth: 16 },
        2: { cellWidth: 34 },
        3: { cellWidth: 22 },
        4: { cellWidth: "auto" },
        5: { cellWidth: 16, halign: "right" },
        6: { cellWidth: 22, halign: "right" },
        7: { cellWidth: 22, halign: "right" },
        8: { cellWidth: 22, halign: "right" },
        9: { cellWidth: 22, halign: "right" },
        10: { cellWidth: 22, halign: "right" },
        11: { cellWidth: 24, halign: "right" },
      },
      didParseCell: (data) => {
        if (data.section === "body" && dayTotalRows.has(data.row.index)) {
          data.cell.styles.fontStyle = "bold"
          data.cell.styles.fillColor = [241, 245, 249]
        }
      },
    })

    // Opening / closing balance per customer, with a total row
    const summaryRows = customerSummary.rows.map((row) => [
      row.customerName,
      rs(row.opening),
      boxCount(row.boxes),
      rs(row.cash),
      rs(row.credit),
      rs(row.received),
      rs(row.closing),
    ])
    const { totals } = customerSummary
    summaryRows.push(["Total", rs(totals.opening), boxCount(totals.boxes), rs(totals.cash), rs(totals.credit), rs(totals.received), rs(totals.closing)])
    autoTable(doc, {
      startY: ((doc as any).lastAutoTable.finalY || 42) + 10,
      head: [["Customer", "Opening Balance", "Boxes", "Cash Sales", "Credit Sales", "Received", "Closing Balance"]],
      body: summaryRows,
      theme: "grid",
      styles: { fontSize: 9, cellPadding: 2 },
      headStyles: { fillColor: [13, 58, 74], textColor: 255 },
      columnStyles: {
        1: { halign: "right" },
        2: { halign: "right" },
        3: { halign: "right" },
        4: { halign: "right" },
        5: { halign: "right" },
        6: { halign: "right" },
      },
      didParseCell: (data) => {
        if (data.section === "body" && data.row.index === summaryRows.length - 1) {
          data.cell.styles.fontStyle = "bold"
          data.cell.styles.fillColor = [241, 245, 249]
        }
      },
    })

    const fileSlug = customerFilter === "all" ? "all-customers" : customerName.replace(/\s+/g, "-").toLowerCase()
    doc.save(`ledger-${fileSlug}-${new Date().toISOString().split("T")[0]}.pdf`)
  }

  const handleDateFilter = (start: Date | null, end: Date | null, _preset: DatePreset) => {
    setDateFilter({ start, end })
  }

  return (
    <>
      <Navbar />
      <div className="md:pl-64">
        <main className="w-full px-4 sm:px-6 lg:px-10 py-4 sm:py-8">
          {/* Header */}
          <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-4 mb-6 sm:mb-8">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold text-foreground">Customer Ledger</h1>
              <p className="text-muted-foreground mt-1 sm:mt-2 text-sm sm:text-base">
                Daily customer sales with cash, credit and running balances
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
              <Button variant="outline" onClick={exportLedgerToPDF} disabled={filteredEntries.length === 0}>
                Export PDF
              </Button>
              <Button
                variant="outline"
                className="border-red-300 text-red-600 hover:bg-red-50 hover:text-red-700 dark:border-red-800 dark:hover:bg-red-950/30"
                onClick={() => setPaymentDialogType("short")}
              >
                + Short Payment
              </Button>
              <Button onClick={() => setPaymentDialogType("payment")}>+ Receive Payment</Button>
            </div>
          </div>

          <div className="mb-6">
            <DateFilter compact defaultPreset="this_month" onFilter={handleDateFilter}>
              <FilterSelect
                value={customerFilter}
                onValueChange={setCustomerFilter}
                options={[{ value: "all", label: "All Customers" }, ...customers.map((c) => ({ value: c.id, label: c.name }))]}
                className="max-w-[200px]"
                aria-label="Customer"
              />
            </DateFilter>
          </div>

          {/* Cash returns from staff waiting for confirmation */}
          {pendingStaffPayments.length > 0 && (
            <Card className="mb-6 p-4 border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/20">
              <div className="font-semibold text-amber-800 dark:text-amber-300">
                Cash returned by staff — confirm when you receive it
              </div>
              <div className="mt-3 space-y-2">
                {pendingStaffPayments.map((payment) => (
                  <div key={payment.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span>
                      <span className="font-semibold">{payment.staffName}</span>: {rs(payment.amount)}
                      <span className="text-muted-foreground">
                        {" "}
                        · {payment.date.toDate().toLocaleString()}
                        {payment.note ? ` · ${payment.note}` : ""}
                      </span>
                    </span>
                    <span className="inline-flex gap-3">
                      <button
                        onClick={() => handleConfirmStaffPayment(payment)}
                        className="text-xs font-semibold text-green-600 hover:underline"
                      >
                        Confirm
                      </button>
                      <button
                        onClick={() =>
                          handleDeleteStaffPayment(
                            payment.id,
                            `Reject cash return of ${rs(payment.amount)} from ${payment.staffName}? The cash stays in their hand.`,
                            "Cash return rejected"
                          )
                        }
                        className="text-xs text-red-600 hover:underline"
                      >
                        Reject
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Summary */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3 sm:gap-4 mb-6">
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Opening Balance</div>
              <div className={`text-xl sm:text-2xl font-bold mt-1 sm:mt-2 ${balanceColor(customerSummary.totals.opening)}`}>
                {rs(customerSummary.totals.opening)}
              </div>
              <div className="text-xs text-muted-foreground mt-1">
                {dateFilter.start ? `Before ${dateFilter.start.toLocaleDateString()}` : "Start of records"}
              </div>
            </Card>
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Cash Sales</div>
              <div className="text-xl sm:text-2xl font-bold text-green-600 mt-1 sm:mt-2">{rs(customerSummary.totals.cash)}</div>
            </Card>
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Credit Sales</div>
              <div className="text-xl sm:text-2xl font-bold text-amber-600 mt-1 sm:mt-2">{rs(customerSummary.totals.credit)}</div>
            </Card>
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Payments Received</div>
              <div className="text-xl sm:text-2xl font-bold text-blue-600 mt-1 sm:mt-2">{rs(customerSummary.totals.received)}</div>
            </Card>
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Cash from Staff</div>
              <div className="text-xl sm:text-2xl font-bold text-teal-600 mt-1 sm:mt-2">{rs(staffCashTotal)}</div>
            </Card>
            <Card className="p-4 sm:p-6">
              <div className="text-xs sm:text-sm font-medium text-muted-foreground">Closing Balance</div>
              <div className={`text-xl sm:text-2xl font-bold mt-1 sm:mt-2 ${balanceColor(customerSummary.totals.closing)}`}>
                {rs(customerSummary.totals.closing)}
              </div>
              <div className="text-xs text-muted-foreground mt-1">
                {dateFilter.end ? `As of ${dateFilter.end.toLocaleDateString()}` : "As of now"}
              </div>
            </Card>
          </div>

          {loading ? (
            <div className="flex items-center justify-center min-h-[200px]">
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary"></div>
            </div>
          ) : days.length === 0 ? (
            <Card className="p-8 text-center text-muted-foreground">No ledger entries for this selection.</Card>
          ) : (
            <div className="space-y-6">
              {days.map((day) => (
                <Card key={day.key} className="overflow-hidden">
                  {/* Day header with daily totals */}
                  <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 px-4 py-3 bg-muted/50 border-b border-border">
                    <h2 className="font-semibold">
                      {day.date.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" })}
                    </h2>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                      <span>
                        Boxes: <span className="font-semibold">{boxCount(sum(day.entries, "boxes"))}</span>
                      </span>
                      <span>
                        Sales: <span className="font-semibold">{rs(sum(day.entries, "total"))}</span>
                      </span>
                      <span className="text-green-600">
                        Cash: <span className="font-semibold">{rs(sum(day.entries, "cash"))}</span>
                      </span>
                      <span className="text-amber-600">
                        Credit: <span className="font-semibold">{rs(sum(day.entries, "credit"))}</span>
                      </span>
                      <span className="text-blue-600">
                        Received: <span className="font-semibold">{rs(sum(day.entries, "paymentReceived"))}</span>
                      </span>
                      {sum(day.entries, "staffCash") > 0 && (
                        <span className="text-teal-600">
                          From staff: <span className="font-semibold">{rs(sum(day.entries, "staffCash"))}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[1080px]">
                      <thead>
                        <tr className="border-b border-border text-sm">
                          <th className="text-left py-2 px-4 font-semibold">Time</th>
                          <th className="text-left py-2 px-4 font-semibold">Customer / Staff</th>
                          <th className="text-left py-2 px-4 font-semibold">Entry</th>
                          <th className="text-left py-2 px-4 font-semibold">Details</th>
                          <th className="text-right py-2 px-4 font-semibold">Boxes</th>
                          <th className="text-right py-2 px-4 font-semibold">Sale Total</th>
                          <th className="text-right py-2 px-4 font-semibold">Cash</th>
                          <th className="text-right py-2 px-4 font-semibold">Credit</th>
                          <th className="text-right py-2 px-4 font-semibold">Received</th>
                          <th className="text-right py-2 px-4 font-semibold">From Staff</th>
                          <th className="text-right py-2 px-4 font-semibold">Balance</th>
                          <th className="py-2 px-4"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {day.entries.map((entry) => (
                          <tr key={entry.id} className="border-b border-border last:border-0 text-sm hover:bg-muted/30">
                            <td className="py-2 px-4 text-muted-foreground whitespace-nowrap">
                              {entry.date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            </td>
                            <td className="py-2 px-4 font-medium">{entry.customerName}</td>
                            <td className="py-2 px-4">
                              <span
                                className={`px-2 py-0.5 rounded text-xs font-medium ${
                                  entry.kind === "sale"
                                    ? "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300"
                                    : entry.kind === "staffCash"
                                      ? "bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300"
                                      : entry.kind === "short"
                                        ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300"
                                        : "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                                }`}
                              >
                                {entry.reference}
                              </span>
                            </td>
                            <td className="py-2 px-4 text-muted-foreground max-w-xs">
                              <span className="line-clamp-2">{entry.details}</span>
                            </td>
                            <td className="py-2 px-4 text-right font-medium">
                              {entry.kind === "sale" ? boxCount(entry.boxes) : "—"}
                            </td>
                            <td className="py-2 px-4 text-right">{entry.kind === "sale" ? rs(entry.total) : "—"}</td>
                            <td className="py-2 px-4 text-right text-green-600">{entry.cash ? rs(entry.cash) : "—"}</td>
                            <td className="py-2 px-4 text-right text-amber-600">{entry.credit ? rs(entry.credit) : "—"}</td>
                            <td className={`py-2 px-4 text-right ${entry.paymentReceived < 0 ? "text-red-600 font-medium" : "text-blue-600"}`}>
                              {entry.paymentReceived ? rs(entry.paymentReceived) : "—"}
                            </td>
                            <td className="py-2 px-4 text-right text-teal-600">{entry.staffCash ? rs(entry.staffCash) : "—"}</td>
                            <td className={`py-2 px-4 text-right font-semibold ${entry.balance > 0 ? "text-red-600" : ""}`}>
                              {entry.kind === "staffCash" ? "—" : rs(entry.balance)}
                            </td>
                            <td className="py-2 px-4 text-right">
                              {entry.kind === "staffCash" && (
                                <button
                                  onClick={() =>
                                    handleDeleteStaffPayment(
                                      entry.id.replace(/^staffcash-/, ""),
                                      `Delete cash of ${rs(entry.staffCash)} received from ${entry.customerName}? It goes back to their cash in hand.`,
                                      "Entry deleted"
                                    )
                                  }
                                  className="text-xs text-red-600 hover:underline"
                                >
                                  Delete
                                </button>
                              )}
                              {(entry.kind === "payment" || entry.kind === "short") && (
                                <button
                                  onClick={() => handleDeletePayment(entry)}
                                  className="text-xs text-red-600 hover:underline"
                                >
                                  Delete
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              ))}
            </div>
          )}

          <ReceivePaymentDialog
            open={paymentDialogType !== null}
            onOpenChange={(open) => !open && setPaymentDialogType(null)}
            defaultType={paymentDialogType || "payment"}
            customers={customers}
            balances={balances}
            defaultCustomerId={customerFilter !== "all" ? customerFilter : undefined}
            onSaved={fetchData}
          />
        </main>
      </div>
    </>
  )
}

export default function Ledger() {
  return (
    <Suspense>
      <LedgerContent />
    </Suspense>
  )
}
