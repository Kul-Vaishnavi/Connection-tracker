# Outreach HQ

A LinkedIn outreach tracker — pipeline stages, follow-up reminders, LinkedIn
CSV import, and stats. Built with Vite + React. Optionally syncs to a Google
Sheet so your pipeline follows you across devices.

## Run it locally

```bash
npm install
npm run dev
```

Open the printed local URL (usually http://localhost:5173).

Without any setup, contacts are saved to your browser's `localStorage` — this
works great on one device but won't follow you anywhere else. To sync across
devices, set up Google Sheets sync below.

## Google Sheets sync setup

This connects the app to a Google Sheet through a small Apps Script "web app"
that acts as a tiny API. Takes about 5 minutes.

### 1. Create the Google Sheet

1. Go to [sheets.google.com](https://sheets.google.com) and click **Blank** to
   create a new spreadsheet.
2. Rename it to something like "Outreach Tracker Data" (top-left, click the
   title).
3. You don't need to create a "Contacts" tab yourself — the script creates it
   automatically the first time it runs.

### 2. Paste in the Apps Script code

1. In the Sheet, go to **Extensions > Apps Script**. This opens the Apps
   Script editor in a new tab.
2. You'll see a default file called `Code.gs` with a placeholder
   `myFunction`. Select all the text in the editor (Ctrl+A / Cmd+A) and
   delete it.
3. Open [`Code.gs`](Code.gs) from this repo, copy its entire contents, and
   paste it into the Apps Script editor.
4. Click the **Save project** icon (floppy disk) or press Ctrl+S / Cmd+S.
5. Rename the project (click "Untitled project" top-left) to something like
   "Outreach Tracker API" — optional, just for your own reference.

### 3. Deploy it as a web app

1. In the Apps Script editor, click **Deploy > New deployment** (top-right).
2. Click the gear icon next to "Select type" and choose **Web app**.
3. Fill in the deployment settings:
   - **Description**: anything, e.g. "outreach sync"
   - **Execute as**: **Me** (your Google account)
   - **Who has access**: **Anyone** (this does *not* expose your Sheet
     publicly — it only allows requests to reach this specific script URL;
     without your secret URL nobody can call it)
4. Click **Deploy**.
5. Google will ask you to authorize the script. Click **Authorize access**,
   pick your Google account, then click **Advanced** > **Go to "Outreach
   Tracker API" (unsafe)** > **Allow**. (This warning is expected — it's your
   own script running under your own account, not a third-party app.)
6. After deploying, you'll see a **Web app URL** that looks like:
   `https://script.google.com/macros/s/AKfycb.../exec`
   Copy this URL.

> **If you ever edit Code.gs later**: re-deploying requires **Deploy > Manage
> deployments > (pencil/edit icon) > New version > Deploy** — a plain "Save"
> in the editor does not update the live web app.

### 4. Connect the app to your Sheet

1. In Outreach HQ, click the **⚙** gear icon in the header.
2. Paste the Web app URL you copied into the "Google Sheets sync" box.
3. Click **Save**.
4. The sync badge under the header buttons should switch to **Synced**. Add
   or edit a contact and check your Google Sheet — a "Contacts" tab appears
   with a row per contact.

The script URL is stored in your browser's `localStorage`, so you'll need to
paste it again on each new browser/device you use — that's expected, it's how
each device finds your Sheet.

To disconnect and go back to local-only storage, open the settings panel and
click **Disconnect**.

### How the sync works

- On load, the app fetches all contacts from the Sheet.
- After any edit, changes are pushed to the Sheet automatically (debounced by
  ~900ms so rapid edits, like typing in a notes field, don't spam requests).
- It's "last write wins" — if you edit the same contact from two devices at
  nearly the same time, whichever save lands last overrides the other. Fine
  for a single-user tracker; not built for concurrent multi-user editing.
- The sync badge shows **Synced**, **Syncing…**, or **Offline** (network/
  script error — your local edits are still kept, just not pushed yet).

## Deploy to GitHub Pages

This repo ships with a GitHub Actions workflow ([.github/workflows/deploy.yml](.github/workflows/deploy.yml))
that builds and deploys automatically on every push to `main`.

1. Push this repo to GitHub (see commands below).
2. On GitHub, go to your repo's **Settings > Pages**.
3. Under **Build and deployment > Source**, select **GitHub Actions**.
4. Push (or re-push) to `main` — the **Deploy to GitHub Pages** workflow runs
   automatically (check the **Actions** tab for progress).
5. Once it finishes, your site is live at
   `https://<your-github-username>.github.io/<repo-name>/`
   (also shown in **Settings > Pages** and in the workflow run summary).

The app uses a relative Vite `base` (`./`), so it works at that subpath
without any extra configuration, whatever you name the repo.

## Push to GitHub

From this project directory:

```bash
git add -A
git commit -m "Initial commit: Outreach HQ with Google Sheets sync"
gh repo create outreach-tracker --source=. --public --push
```

(Requires the [GitHub CLI](https://cli.github.com/), already authenticated
via `gh auth login`.)

Or without the GitHub CLI — create an empty repo at github.com/new first,
then:

```bash
git add -A
git commit -m "Initial commit: Outreach HQ with Google Sheets sync"
git remote add origin https://github.com/<your-username>/<repo-name>.git
git branch -M main
git push -u origin main
```

## Project structure

```
src/
  outreach-tracker.jsx   # main component: pipeline, stats, CSV import, sync
  App.jsx                # renders OutreachTracker
  main.jsx               # React entry point
Code.gs                   # Google Apps Script backend (paste into Apps Script editor)
.github/workflows/deploy.yml  # GitHub Pages deploy on push to main
```
