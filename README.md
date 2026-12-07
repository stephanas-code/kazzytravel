# Kazzy Travels & Tours website

This is a small Node.js website with no third-party runtime packages. Public pages are static HTML/CSS; the server stores opportunities, partner applications, and agreements in `data/kazzy.json`.

## Run locally

1. Install Node.js 18 or newer.
2. Open PowerShell in this folder and set a one-time setup key:

   ```powershell
   $env:KAZZY_SETUP_KEY = "use-a-long-random-one-time-key"
   node server.js
   ```

3. Open `http://localhost:4173/admin.html`. Create the first admin account with the setup key, an admin email, and a password of at least 12 characters. The setup key is only accepted before the first account is created.
4. Use `http://localhost:4173` to view the public website. Keep the server running while using the site.

## Deploy on Vercel

This repository includes `vercel.json` and a Vercel Function at `api/index.js`. The local Node server stores data in a JSON file; the Vercel version stores it in Upstash Redis because Vercel Functions have a read-only filesystem outside temporary scratch space. Vercel Marketplace storage integrations include Upstash Redis for this purpose ([Vercel storage docs](https://vercel.com/docs/storage), [function runtime filesystem docs](https://vercel.com/docs/functions/runtimes)).

1. Push this repository to GitHub and import it as a project in Vercel.
2. In the Vercel project, add an Upstash Redis database from **Storage / Marketplace** and connect it to the project. Vercel should provide `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` as environment variables.
3. Add two more environment variables for Production (and Preview if you want admin access on preview deployments):
   - `KAZZY_SETUP_KEY`: a long, one-time key to protect creation of the first admin account.
   - `KAZZY_SESSION_SECRET`: a separate random secret used to sign admin sessions. Generate one with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`.
4. Redeploy, open `/admin.html`, and create the first admin account using `KAZZY_SETUP_KEY`. After account creation, the setup key cannot create another admin.

Opportunities, partner applications, admin credentials and signed agreements persist in the connected Redis database. Keep its credentials private and restrict database access. The local `server.js` continues using `data/kazzy.json` for local development; local and Vercel data stores are separate.

## Admin workflow

- Add opportunities as drafts, then publish them when the details are confirmed. Only published listings appear publicly.
- Review partner applications and update their review status.
- In **Agent setup**, save the agent name and optionally draw a signature. Each new agreement automatically includes the saved signature; when no drawn signature is saved, the agent name appears as a script-style electronic signature. The client can review and sign using the private link. Open the agreement and use **Print / save as PDF** for a paper or PDF copy.
- The agreement includes the visa decision clause shown in the admin form. Confirm any additional service and fee terms with the client before both parties sign.

## Hosting and data

Partner applications contain business contact information. Agreement records contain client names, contact details and signatures. The JSON data file is intentionally blocked from public web access; restrict server and backup access as well. Back up `data/kazzy.json` securely.

For public hosting, use a maintained server with HTTPS, set `KAZZY_SECURE_COOKIES=1`, configure a strong one-time `KAZZY_SETUP_KEY`, and protect the data directory and backups. Set the `PORT` environment variable if the host requires a different port. Admin sessions end when the server restarts. This starter does not send email notifications or provide a hosted electronic-signature certificate service.
