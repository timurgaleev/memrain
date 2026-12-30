# Contacts (Google Contacts, Outlook contacts)

The contacts connector keeps your address book in the brain: one person page
per contact, with its emails and phone numbers as aliases, so the brain can
recognise the person by either. It reads only; it never adds, changes or
deletes a contact.

Your address book is the most personal data the brain holds, so a contacts
source is always **owner-only**: only you (the operator, or a credential bound
to you) read it. No collection or public read opens it, and
`memrain sources owner-only <id> off` cannot turn that off.

## Connect

All of it can be done in the admin: choose the contacts service under
**Connected accounts → Add account** (the form adds a source for it when there is
none), sign in at the provider, then press **Check contacts** on the account and, when the numbers look
right, **Start syncing contacts**, which saves your yes and turns the account's
sync on in one step. If the account or the address book changed since the check,
nothing is saved and the page shows the new numbers first. The same steps on the
command line:

1. Create the source: `memrain sources register contacts --kind contacts --path-prefix people/`
   (any id; the kind is what matters).
2. Connect the account like any other Google or Microsoft service,
   picking **contacts** (Google, scope `contacts.readonly`) or
   **outlook_contacts** (Microsoft, permission `Contacts.Read`). Connecting it
   does not touch the grants of your mail, calendar or drive accounts: it is a
   separate service with its own consent.
3. Run the dry run (nothing syncs before it is confirmed):

   ```bash
   memrain connectors contacts <account-id>
   ```

   It lists the whole address book from the provider and writes no page, link
   or review (a token refresh still renews the stored credential). It
   reports how many person pages the first sync would create, and how many
   contacts it would link to a person page you already have (see below), how
   many match two or more pages, how many match none, and how many have no
   email or phone to match on. It prints a plan hash.
4. Confirm: `memrain connectors contacts <account-id> --apply --plan-hash <hash>`.
   It lists again and refuses if anything changed since the dry run, or if
   the provider listed a contact the connector could not read. Then the
   account syncs like any other connector.

## Who is linked to whom

A contact page is linked (`same_as`) to an existing person page only when
exactly one person page of the brain declares one of the contact's emails or
phone numbers (as an alias, or in its `email`, `emails`, `phone` or `phones`
fields). Names never link. A shared desk address (`info@`, `team@` ...) is not
a key, and neither is an address a Google card only inherits from a linked
Google account. Person pages in other contacts sources are never candidates.

When two or more person pages match, nothing is linked and the contact waits
for you: the dry run lists these under `reviews_waiting` (contact page and the
candidate pages, never the address). Merge or fix the person pages, and the
next sync settles it: after a person page changes, the next sync checks each
contact's link again, so a link that stopped holding goes and a match that
appeared is made.

## No link to the original

Other pages from an account link back to where they came from. A contact's page does not:
neither Google nor Microsoft gives apps an address for a single contact. The page says so.

## Changes and deletions

- **Google**: later syncs read only the changes (People API sync token). A
  contact you delete is soft-deleted in the brain (recoverable at first; many
  at once are [checked one by one](./ENABLE.md#when-items-disappear-at-the-service)
  first), and its link and waiting review go with it.
  Google expires a sync token after about a week; the connector then lists
  the whole address book again, asks Google about each contact that listing no
  longer has, and deletes those it does not find (a listing that met an entry it could not read deletes nothing and is
  repeated a day later). A contact Google gives a new id keeps one page.
- **Outlook**: the address book is listed whole at most every six hours.
  Memrain asks Microsoft about each contact the listing no longer has, and
  soft-deletes it once Microsoft says it is not there. A contact you move to
  another contacts folder gets a new id, and only the main folder is read, so
  its page goes too.

While a listing of a large address book takes several runs, each run first reads
the contacts added or changed since the run before. A contact deleted meanwhile
goes when the listing ends. Microsoft does not promise to filter contacts by the
time they changed: if it refuses, new Outlook contacts come with the listing.

Contacts are never removed for age: a contact stays until you delete it.
No model is called; only the usual embeddings of the person pages are paid,
under the account's daily cap.
