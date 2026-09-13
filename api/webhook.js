// api/webhook.js
// Harbor View Realty Voice Agent backend — handles Vapi function calls
// for listing lookup, viewing availability, and booking.

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  try {
    const payload = req.body;
    const functionName = payload?.functionCall?.name || payload?.function_name;

    if (functionName === 'get_listings') return await handleGetListings(res);
    if (functionName === 'check_viewing_availability')
      return await handleCheckAvailability(payload, res);
    if (functionName === 'book_viewing') return await handleBookViewing(payload, res);
    if (functionName === 'log_lead') return await handleLogLead(payload, res);

    console.log('Received webhook payload:', payload);
    return res.status(200).json({ status: 'success', message: 'Webhook received' });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(500).json({ status: 'error', message: 'Something went wrong' });
  }
}

// Return all active listings
async function handleGetListings(res) {
  const { data, error } = await supabase
    .from('listings')
    .select('*')
    .eq('is_active', true);

  if (error) {
    console.error('Error fetching listings:', error);
    return res.status(500).json({ status: 'error', message: 'Could not fetch listings' });
  }

  return res.status(200).json({ status: 'success', listings: data });
}

// Same pattern as the PRAX project: fixed windows minus existing bookings
async function handleCheckAvailability(payload, res) {
  const requestedDate = payload?.parameters?.date;

  if (!requestedDate) {
    return res.status(400).json({ status: 'error', message: 'A date is required' });
  }

  const dayOfWeek = new Date(requestedDate + 'T00:00:00').getDay();

  const { data: windows, error: windowsError } = await supabase
    .from('availability')
    .select('start_time, end_time')
    .eq('day_of_week', dayOfWeek)
    .eq('is_active', true);

  if (windowsError) {
    console.error('Error fetching availability windows:', windowsError);
    return res.status(500).json({ status: 'error', message: 'Could not fetch availability' });
  }

  const { data: existingViewings, error: viewingsError } = await supabase
    .from('viewings')
    .select('start_time, end_time')
    .eq('viewing_date', requestedDate);

  if (viewingsError) {
    console.error('Error fetching viewings:', viewingsError);
    return res.status(500).json({ status: 'error', message: 'Could not fetch viewings' });
  }

  const SLOT_MINUTES = 30;
  const openSlots = [];

  for (const window of windows) {
    const slots = generateSlots(window.start_time, window.end_time, SLOT_MINUTES);
    for (const slot of slots) {
      const isTaken = existingViewings.some((v) =>
        overlaps(slot.start, slot.end, v.start_time, v.end_time)
      );
      if (!isTaken) openSlots.push(slot);
    }
  }

  return res.status(200).json({ status: 'success', date: requestedDate, availableSlots: openSlots });
}

async function handleBookViewing(payload, res) {
  const { listing_id, date, start_time, end_time, caller_name, caller_phone } =
    payload?.parameters || {};

  if (!listing_id || !date || !start_time || !end_time || !caller_phone) {
    return res.status(400).json({
      status: 'error',
      message: 'listing_id, date, start_time, end_time, and caller_phone are required',
    });
  }

  const { data: conflicts, error: conflictError } = await supabase
    .from('viewings')
    .select('id')
    .eq('viewing_date', date)
    .lt('start_time', end_time)
    .gt('end_time', start_time);

  if (conflictError) {
    console.error('Error checking for conflicts:', conflictError);
    return res.status(500).json({ status: 'error', message: 'Could not verify availability' });
  }

  if (conflicts && conflicts.length > 0) {
    return res.status(409).json({
      status: 'error',
      message: 'That slot was just booked. Please choose another time.',
    });
  }

  const { data: viewing, error: insertError } = await supabase
    .from('viewings')
    .insert([{ listing_id, viewing_date: date, start_time, end_time, caller_name, caller_phone }])
    .select()
    .single();

  if (insertError) {
    console.error('Error creating viewing:', insertError);
    return res.status(500).json({ status: 'error', message: 'Could not book viewing' });
  }

  await supabase.from('call_records').insert([
    { caller_phone, outcome: 'Viewing Booked', notes: `Booked ${date} ${start_time}-${end_time}` },
  ]);

  return res.status(200).json({ status: 'success', message: 'Viewing booked', viewing });
}

async function handleLogLead(payload, res) {
  const { caller_name, caller_phone, property_interest, budget, timeline, message } =
    payload?.parameters || {};

  if (!caller_phone) {
    return res.status(400).json({ status: 'error', message: 'caller_phone is required' });
  }

  const { error } = await supabase
    .from('leads')
    .insert([{ caller_name, caller_phone, property_interest, budget, timeline, message }]);

  if (error) {
    console.error('Error logging lead:', error);
    return res.status(500).json({ status: 'error', message: 'Could not log lead' });
  }

  return res.status(200).json({ status: 'success', message: 'Lead logged' });
}

// Helpers (same as PRAX project)
function generateSlots(startTime, endTime, slotMinutes) {
  const slots = [];
  let current = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  while (current + slotMinutes <= end) {
    slots.push({ start: minutesToTime(current), end: minutesToTime(current + slotMinutes) });
    current += slotMinutes;
  }
  return slots;
}

function timeToMinutes(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(mins) {
  const h = Math.floor(mins / 60).toString().padStart(2, '0');
  const m = (mins % 60).toString().padStart(2, '0');
  return `${h}:${m}:00`;
}

function overlaps(startA, endA, startB, endB) {
  return timeToMinutes(startA) < timeToMinutes(endB) && timeToMinutes(startB) < timeToMinutes(endA);
}

