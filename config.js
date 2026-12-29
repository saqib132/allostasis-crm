// Publishable key: safe in the browser. Row Level Security only lets signed-in users read data.
export const SUPABASE_URL = 'https://zpxgkqltcgtdrmxemrkn.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_CvNykuidLWtm5aaXLKUbrQ_Uexi6plD';
export const TOTAL_STEPS = 5;

// Calendly booking pages. Used for {{booking_link}} when a sequence has no link of its own.
export const DEFAULT_BOOKING_LINK = 'https://calendly.com/trueselfhealth/coaching-consultation';
// Event type (from the lead's booking) -> the booking page to send them back to.
export const BOOKING_LINKS = {
  'https://api.calendly.com/event_types/1f992656-25c2-47ff-9878-4e1d5f0a5659': 'https://calendly.com/trueselfhealth/athlete-alignment-call',
  'https://api.calendly.com/event_types/eb1d0609-93de-4496-a573-69c212a3bbf7': DEFAULT_BOOKING_LINK
};
