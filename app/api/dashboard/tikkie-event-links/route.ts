import { NextResponse } from "next/server"
import { requireApiUser } from "@/lib/auth/server"
import { createEventTikkieLink } from "@/lib/domain/finance/tikkie-event-links"
import { isDonationLink } from "@/lib/domain/finance/tikkie-link-purpose"
import {
  enforceTikkieMonthlyCreationQuota,
  getTikkieMonthlyCreationQuotaStatus,
  TikkieMonthlyQuotaExceededError,
} from "@/lib/domain/finance/tikkie-quota"
import { TikkieApiError } from "@/lib/integrations/tikkie/client"
import { api } from "@/lib/convex/api"
import { convexMutation, convexQuery } from "@/lib/convex/server"
import type { Id } from "@/convex/_generated/dataModel"
import { enforceRateLimit } from "@/lib/rate-limit"

type UnifiedPayment = {
  _id: string
  source: "tikkie" | "bank_transfer" | "cash"
  sourceId?: string
  payerName: string
  payerAccountNumber?: string
  amountMinor: number
  paidAt: number
  orderId?: string
  status?: "auto_matched" | "manual_assignment" | "ambiguous" | "unassigned"
  providerPayload?: unknown
}

type EventTikkiePayment = {
  _id: string
  paymentLinkId: string
  paymentToken: string
  payerName: string
  amountMinor: number
  paidAt: number
  matchStatus: "unmatched" | "auto_matched" | "manual"
  orderId?: string
}

type EventLinkRow = Record<string, unknown> & { purpose?: string | null }

function readPaymentRequestToken(providerPayload: unknown): string | null {
  if (
    typeof providerPayload !== "object" ||
    providerPayload === null ||
    Array.isArray(providerPayload)
  ) {
    return null
  }

  const token = (providerPayload as Record<string, unknown>).paymentRequestToken
  if (typeof token !== "string") {
    return null
  }

  const normalized = token.trim()
  return normalized || null
}

function mapStatus(
  status: UnifiedPayment["status"]
): EventTikkiePayment["matchStatus"] {
  if (status === "auto_matched") {
    return "auto_matched"
  }

  if (status === "manual_assignment") {
    return "manual"
  }

  return "unmatched"
}

function groupPaymentsByLink(
  links: EventLinkRow[],
  tikkiePayments: UnifiedPayment[]
): EventTikkiePayment[] {
  return links.flatMap((link) => {
    const linkToken =
      typeof link.paymentRequestToken === "string"
        ? link.paymentRequestToken
        : ""

    return tikkiePayments
      .filter((payment) => {
        const sourceId =
          typeof payment.sourceId === "string" ? payment.sourceId.trim() : ""
        if (!sourceId) {
          return false
        }

        const paymentRequestToken = readPaymentRequestToken(
          payment.providerPayload
        )

        return paymentRequestToken === linkToken
      })
      .map((payment) => ({
        _id: payment._id,
        paymentLinkId: String(link._id),
        paymentToken: payment.sourceId ?? payment._id,
        payerName: payment.payerName,
        amountMinor: payment.amountMinor,
        paidAt: payment.paidAt,
        matchStatus: mapStatus(payment.status),
        orderId: payment.orderId,
      }))
  })
}

function badRequest(message: string) {
  return NextResponse.json(
    { error: { code: "BAD_REQUEST", message } },
    { status: 400 }
  )
}

function parseAmountMinor(
  value: unknown
): { amountMinor: number | undefined } | { error: string } {
  if (value === undefined) {
    return { amountMinor: undefined }
  }

  if (!Number.isInteger(value) || Number(value) < 0) {
    return {
      error: "'amountMinor' must be a non-negative integer when provided",
    }
  }

  return { amountMinor: Number(value) }
}

function parseAmountEuro(
  value: unknown
): { amountMinor: number | undefined } | { error: string } {
  if (value === undefined) {
    return { amountMinor: undefined }
  }

  if (typeof value !== "string") {
    return { error: "'amountEuro' must be a string when provided" }
  }

  const normalized = value.trim().replace(",", ".")
  if (!normalized) {
    return { error: "'amountEuro' cannot be empty" }
  }

  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    return {
      error: "'amountEuro' must be a non-negative number with up to 2 decimals",
    }
  }

  const euros = Number(normalized)
  if (!Number.isFinite(euros) || euros < 0) {
    return {
      error: "'amountEuro' must be a non-negative number with up to 2 decimals",
    }
  }

  return { amountMinor: Math.round(euros * 100) }
}

function parseExpiryDate(
  value: unknown
): { expiryDate: string | undefined } | { error: string } {
  if (value === undefined) {
    return { expiryDate: undefined }
  }

  if (typeof value !== "string") {
    return { error: "'expiryDate' must be a string when provided" }
  }

  const normalized = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return { error: "'expiryDate' must use YYYY-MM-DD format" }
  }

  const parsed = new Date(`${normalized}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime())) {
    return { error: "'expiryDate' is invalid" }
  }

  return { expiryDate: normalized }
}

export async function GET(request: Request) {
  const rateLimited = enforceRateLimit(
    request,
    "dashboard:tikkie-event-links:get"
  )
  if (rateLimited) return rateLimited

  const authResult = await requireApiUser()
  if (authResult instanceof NextResponse) return authResult

  const url = new URL(request.url)
  const eventId = url.searchParams.get("eventId")
  if (!eventId) return badRequest("Missing 'eventId' parameter")

  try {
    const allLinks = await convexQuery(api.tikkie.getPaymentLinks, {})
    const eventLinks = (allLinks as EventLinkRow[])
      .filter((link) => link.linkType === "event" && link.eventId === eventId)
      .sort((a, b) => {
        const timeDiff =
          ((b._creationTime as number | undefined) ?? 0) -
          ((a._creationTime as number | undefined) ?? 0)
        if (timeDiff !== 0) return timeDiff
        return String(b._id).localeCompare(String(a._id))
      })

    if (eventLinks.length === 0) {
      const quota = await getTikkieMonthlyCreationQuotaStatus()
      return NextResponse.json({
        link: null,
        links: [],
        donationLink: null,
        donationLinks: [],
        payments: [],
        donationPayments: [],
        quota,
        stats: {
          totalPayments: 0,
          matchedPayments: 0,
          unmatchedPayments: 0,
          totalAmountMinor: 0,
        },
        donationStats: {
          totalPayments: 0,
          totalAmountMinor: 0,
        },
      })
    }

    const donationLinks = eventLinks.filter((link) => isDonationLink(link))
    const paymentLinks = eventLinks.filter((link) => !isDonationLink(link))

    const tikkiePayments = (await convexQuery(api.payments.getPayments, {
      source: "tikkie",
    })) as UnifiedPayment[]

    const payments = groupPaymentsByLink(paymentLinks, tikkiePayments)
    const donationPayments = groupPaymentsByLink(donationLinks, tikkiePayments)

    const matchedPayments = payments.filter(
      (payment) => payment.matchStatus !== "unmatched"
    )
    const unmatchedPayments = payments.filter(
      (payment) => payment.matchStatus === "unmatched"
    )
    const totalAmountMinor = payments.reduce(
      (sum, payment) => sum + payment.amountMinor,
      0
    )
    const donationTotalAmountMinor = donationPayments.reduce(
      (sum, payment) => sum + payment.amountMinor,
      0
    )
    const quota = await getTikkieMonthlyCreationQuotaStatus()

    return NextResponse.json({
      link: paymentLinks[0] ?? null,
      links: paymentLinks,
      donationLink: donationLinks[0] ?? null,
      donationLinks,
      payments,
      donationPayments,
      quota,
      stats: {
        totalPayments: payments.length,
        matchedPayments: matchedPayments.length,
        unmatchedPayments: unmatchedPayments.length,
        totalAmountMinor,
      },
      donationStats: {
        totalPayments: donationPayments.length,
        totalAmountMinor: donationTotalAmountMinor,
      },
    })
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to fetch event Tikkie data"
    return badRequest(message)
  }
}

export async function POST(request: Request) {
  const rateLimited = enforceRateLimit(
    request,
    "dashboard:tikkie-event-links:post"
  )
  if (rateLimited) return rateLimited

  const authResult = await requireApiUser()
  if (authResult instanceof NextResponse) return authResult

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return badRequest("Request body must be valid JSON")
  }

  const eventId = typeof body.eventId === "string" ? body.eventId : undefined
  const providerEventId =
    typeof body.providerEventId === "string" ? body.providerEventId : undefined
  if (!eventId || !providerEventId) {
    return badRequest("'eventId' and 'providerEventId' are required")
  }

  const parsedAmountEuro = parseAmountEuro(body.amountEuro)
  if ("error" in parsedAmountEuro) {
    return badRequest(parsedAmountEuro.error)
  }

  const parsedAmountMinor =
    parsedAmountEuro.amountMinor !== undefined
      ? parsedAmountEuro
      : parseAmountMinor(body.amountMinor)
  if ("error" in parsedAmountMinor) {
    return badRequest(parsedAmountMinor.error)
  }

  const parsedExpiryDate = parseExpiryDate(body.expiryDate)
  if ("error" in parsedExpiryDate) {
    return badRequest(parsedExpiryDate.error)
  }

  const parsedPurpose = body.purpose
  if (
    parsedPurpose !== undefined &&
    parsedPurpose !== "payment" &&
    parsedPurpose !== "donation"
  ) {
    return badRequest("'purpose' must be 'payment' or 'donation' when provided")
  }

  try {
    const quotaBefore = await enforceTikkieMonthlyCreationQuota()

    const result = await createEventTikkieLink({
      eventId,
      providerEventId,
      amountMinor: parsedAmountMinor.amountMinor,
      description:
        typeof body.description === "string" ? body.description : undefined,
      expiryDate: parsedExpiryDate.expiryDate,
      expiryDays:
        typeof body.expiryDays === "number" ? body.expiryDays : undefined,
      purpose: parsedPurpose ?? "payment",
      donationLocationLabel:
        parsedPurpose === "donation" &&
        typeof body.donationLocationLabel === "string"
          ? body.donationLocationLabel
          : undefined,
    })

    const quotaAfter = result.created
      ? await getTikkieMonthlyCreationQuotaStatus()
      : quotaBefore

    return NextResponse.json(
      {
        ok: true,
        created: result.created,
        link: result.link,
        quota: {
          before: quotaBefore,
          after: quotaAfter,
        },
      },
      { status: result.created ? 201 : 200 }
    )
  } catch (error) {
    if (error instanceof TikkieMonthlyQuotaExceededError) {
      return NextResponse.json(
        {
          error: {
            code: "TIKKIE_QUOTA_EXCEEDED",
            message: error.message,
          },
          quota: error.quota,
        },
        { status: 429 }
      )
    }

    if (error instanceof TikkieApiError) {
      return NextResponse.json(
        { error: { code: `TIKKIE_${error.kind}`, message: error.message } },
        { status: error.status >= 500 ? 502 : error.status }
      )
    }
    const message =
      error instanceof Error
        ? error.message
        : "Failed to create event Tikkie link"
    return badRequest(message)
  }
}

export async function PATCH(request: Request) {
  const rateLimited = enforceRateLimit(
    request,
    "dashboard:tikkie-event-links:patch"
  )
  if (rateLimited) return rateLimited

  const authResult = await requireApiUser()
  if (authResult instanceof NextResponse) return authResult

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return badRequest("Request body must be valid JSON")
  }

  const paymentId =
    typeof body.paymentId === "string" ? body.paymentId : undefined
  const orderId = typeof body.orderId === "string" ? body.orderId : undefined
  if (!paymentId || !orderId) {
    return badRequest("'paymentId' and 'orderId' are required")
  }

  try {
    const result = await convexMutation(api.payments.assignPaymentToOrder, {
      paymentId: paymentId as Id<"payments">,
      orderId: orderId as Id<"orders">,
      status: "manual_assignment",
      matchedBy: "dashboard",
    })
    return NextResponse.json({ ok: true, result })
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to match payment"
    return badRequest(message)
  }
}
