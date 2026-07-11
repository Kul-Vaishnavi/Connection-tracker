/**
 * Outreach Tracker — Google Sheets sync backend.
 *
 * Deploy this as a web app (Extensions > Apps Script in your Google Sheet,
 * paste this file as Code.gs, then Deploy > New deployment > Web app).
 * See README.md for the full click-by-click setup.
 *
 * doGet  -> returns { contacts: [...] } read from the "Contacts" sheet
 * doPost -> replaces the "Contacts" sheet contents with the posted
 *           { contacts: [...] } payload (last write wins)
 */

const SHEET_NAME = "Contacts";
const FIELDS = [
  "id", "name", "company", "role", "type", "notes",
  "invitedDate", "acceptedDate", "followUps",
  "respondedDate", "chatScheduledDate", "chatDoneDate", "closed",
];
const DATE_FIELDS = ["invitedDate", "acceptedDate", "respondedDate", "chatScheduledDate", "chatDoneDate"];

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(FIELDS);
  }
  return sheet;
}

// Google Sheets auto-detects and reformats strings that look like dates or
// numbers (e.g. "2026-07-10") unless the column is forced to plain text.
function ensureTextFormat_(sheet, numRows) {
  if (numRows < 1) return;
  sheet.getRange(2, 1, numRows, FIELDS.length).setNumberFormat("@");
}

function rowToContact_(row) {
  const c = {};
  FIELDS.forEach((field, i) => {
    let v = row[i];
    if (v instanceof Date) {
      v = Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
    }
    if (field === "followUps") {
      try {
        v = v ? JSON.parse(v) : [];
      } catch (e) {
        v = [];
      }
    } else if (field === "closed") {
      v = v === true || v === "true" || v === "TRUE";
    } else if (DATE_FIELDS.includes(field)) {
      v = v ? String(v) : null;
    } else {
      v = v === undefined || v === null ? "" : String(v);
    }
    c[field] = v;
  });
  return c;
}

function contactToRow_(c) {
  return FIELDS.map((field) => {
    if (field === "followUps") return JSON.stringify(c.followUps || []);
    if (field === "closed") return !!c.closed;
    const v = c[field];
    return v === undefined || v === null ? "" : v;
  });
}

function doGet(e) {
  const sheet = getSheet_();
  const lastRow = sheet.getLastRow();
  const contacts = lastRow < 2
    ? []
    : sheet.getRange(2, 1, lastRow - 1, FIELDS.length).getValues()
        .filter((row) => row[0] !== "")
        .map(rowToContact_);

  return ContentService
    .createTextOutput(JSON.stringify({ contacts: contacts }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const payload = JSON.parse(e.postData.contents);
    const contacts = Array.isArray(payload) ? payload : (payload.contacts || []);

    const sheet = getSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, FIELDS.length).clearContent();

    if (contacts.length) {
      const rows = contacts.map(contactToRow_);
      sheet.getRange(2, 1, rows.length, FIELDS.length).setValues(rows);
      ensureTextFormat_(sheet, rows.length);
    }

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, count: contacts.length }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}
