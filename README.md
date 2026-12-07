# Callbacks Hub — deploy to Netlify

This project needs a Netlify Function and Netlify Blobs (that is where accounts, call outcomes and customer data live),
so deploy it from a Git repo or with the Netlify CLI. Dragging only the `public` folder into Netlify Drop will NOT work.

## Option A: GitHub (easiest long-term)
1. Create a private GitHub repo and push all files in this folder (not node_modules).
2. Netlify > Add new site > Import from Git > pick the repo. Build command: leave empty. Publish directory: `public`.
3. Deploy. Open the site and sign in.

## Option B: Netlify CLI
    npm install
    npm i -g netlify-cli
    netlify login
    netlify deploy --prod --dir=public --functions=netlify/functions

## Logins
Usernames: admin, karim, sid, yolanda (codes are the ones you supplied). Everyone can change their own code from the header.
Admin can add accounts, reset codes, disable/delete accounts under Team.

## Updating an existing site
Deploy these files over the SAME Netlify site (same repo, or `netlify deploy` linked to that site). Accounts, call history and uploads are kept.

## Adding data
Admin > Add data has separate boxes for VRH, PDR and MCTN.
VRH and PDR add to what is on file. MCTN REPLACES the previous MCTN data.
Nov 2026 MCTN is pre-loaded (seed/mctn.json).

## Family lines
Each callback shows the lines on its BAN by Sub-Rank. A missing number below the highest one is shown as Non-Spacetel
(or "Not confirmed" if the BAN also has a number with a blank Sub-Rank). Nothing is claimed above the highest number.
The 2025 data from your two files is pre-loaded (seed/seed.json) and is loaded into Blobs on first use.
