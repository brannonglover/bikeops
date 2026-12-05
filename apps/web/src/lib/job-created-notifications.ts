import { prisma } from "@/lib/db";
import { sendJobEmail, getTemplateForStage } from "@/lib/email";
import { getTemplateSlugForStage } from "@/lib/sms";
import { sendPushToAllStaff } from "@/lib/push";
import { publishJobEvent } from "@/lib/realtime/publish-job-event";
import { getAppFeatures } from "@/lib/app-settings";
import { mirrorJobStageToCustomerChat } from "@/lib/system-chat";
import { getEffectiveEmailUpdatesConsent } from "@/lib/sms-consent";

type CreatedJob = {
  id: string;
  shopId: string;
  bikeMake: string;
  bikeModel: string;
  deliveryType: string;
  stage?: string;
  customerNotes?: string | null;
  dropOffDate?: Date | string | null;
  pickupDate?: Date | string | null;
  collectionWindowStart?: string | null;
  collectionWindowEnd?: string | null;
  customer: {
    id: string;
    firstName: string;
    lastName: string | null;
    email: string | null;
    emailUpdatesConsent?: boolean | null;
  } | null;
};

/**
 * Everything that follows a staff-created job reaching BOOKED_IN: the booking
 * email, the staff push, the system message in the customer's chat, and the
 * board event.
 *
 * Every route where staff create a booked-in job calls this, so a new route
 * cannot quietly skip one of them (the create-from-chat route once did, and
 * customers never saw the booking in their chat). None of these failing undoes
 * the job, which is already saved; each is logged instead.
 */
export async function announceCreatedJob(job: CreatedJob): Promise<void> {
  const { shopId } = job;

  const templateSlug = getTemplateForStage("BOOKED_IN", job.deliveryType);
  const customerEmail = getEffectiveEmailUpdatesConsent(job.customer)
    ? job.customer?.email?.trim()
    : null;
  if (!customerEmail) {
    console.log("[Job created] No customer email – skipping booking confirmation");
  } else if (!templateSlug) {
    console.warn("[Job created] No template for BOOKED_IN – run `npx prisma db seed` to add templates");
  } else {
    try {
      const result = await sendJobEmail(templateSlug, customerEmail, job);
      if (!result.ok) {
        console.error("[Job created] Booking email failed:", result.error);
      }
    } catch (e) {
      console.error("[Job created] Booking email threw:", e);
    }
  }

  const customerName =
    [job.customer?.firstName, job.customer?.lastName].filter(Boolean).join(" ") || "Walk-in";
  sendPushToAllStaff(shopId, {
    title: "New Job",
    body: `${customerName} — ${job.bikeMake} ${job.bikeModel}`.trim(),
    data: { type: "new_job", jobId: job.id },
  }).catch((e) => console.error("[Job created] Staff push failed:", e));

  const features = await getAppFeatures(shopId);
  if (features.chatEnabled && job.customer?.id) {
    const chatTemplateSlug = getTemplateSlugForStage("BOOKED_IN", job.deliveryType);
    if (chatTemplateSlug) {
      try {
        const shopRow = await prisma.shop.findUnique({
          where: { id: shopId },
          select: { name: true, subdomain: true },
        });
        await mirrorJobStageToCustomerChat({
          shopId,
          customerId: job.customer.id,
          job,
          smsTemplateSlug: chatTemplateSlug,
          shopHint: shopRow ?? undefined,
        });
      } catch (e) {
        console.error("[Job created] stage chat mirror failed:", {
          jobId: job.id,
          customerId: job.customer?.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  await publishJobEvent("job:created", { jobId: job.id, shopId });
}
