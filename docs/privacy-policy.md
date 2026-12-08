# Dewee Chrome Extension privacy policy

Last updated: 8 December 2026

This policy covers the Dewee Chrome extension ("the extension"). The Dewee service you connect it to is covered by the
[Dewee privacy policy](https://dewee.sh/privacy).

## Summary

The extension is a client for your own Dewee account or Dewee Gateway. It sends data only to the Dewee server you
connect it to. It has no analytics, no telemetry, no advertising and no third-party trackers, and it does not sell or
share your data.

## What the extension handles and where it goes

| Data | When | Where it goes | Where it is kept in the browser |
|---|---|---|---|
| Connection profiles (server address, display name, theme, language) | When you add or change a profile | Nowhere | `chrome.storage.local` |
| Your credential: a personal Dewee Gateway API key, or Dewee Cloud sign-in tokens with your Dewee user id (an opaque id, used only to keep one person's browser settings apart from the next person's) | When you connect | Only to that Dewee server, to authenticate requests | `chrome.storage.session` (cleared when the browser closes). Only if you turn on "Remember on this device" is it kept in `chrome.storage.local`. Never in `chrome.storage.sync`. |
| Chat messages you send and agent replies | When you chat | Your Dewee server | Not stored by the extension; history is loaded from the server |
| Text you typed in the chat box and have not sent yet | Never, until you press Send | Nowhere | `chrome.storage.session` (cleared when the browser closes), per conversation; removed when you send it or sign out |
| Values you type into a credential card (for example an API key an agent asks for) | When you submit the card | Only that card's answer endpoint on your Dewee server | Not stored; kept only in the form until it is sent |
| Text you select on a page, with that page's title and address ("Ask Dewee", off by default) | Only when you press Ask Dewee and then Send | Your Dewee server, as a chat message | A draft in `chrome.storage.session` until you send or discard it |
| What you point a quick action at ("Ask Dewee", off by default): the text you selected or the post you right-clicked (its visible text and the addresses of its images and video), the page's title and address, and, only if you also turned on "Ask Dewee in text fields", the text of the field you are in. Never a password, one-time code, payment or other sensitive field | Only when you choose an action from the Ask Dewee button, its menu or the right-click menu | Your Dewee server, as one request for the agent you last used; the answer is shown in the page | Not stored by the extension. Your server keeps the request as a conversation, which you can open in the side panel |
| Visible text of the page you are viewing, with its title and address ("Attach the page you are viewing", off by default) | Only for a page you chose (the tab you opened Dewee on, a page you pressed "Use this page" for, or a site you allowed), and only with a message you send. You can preview and remove it first | Your Dewee server, in that one chat request, after text that looks like a password, key, token or card number is removed | Not stored: kept in the side panel's memory until the tab changes or the panel closes. The list of sites you allowed is kept in `chrome.storage.local` |
| Which buttons, links and fields you use on one site while you record a workflow ("workflow recorder", off by default): each control's role and label, never what you type, choose or see, and nothing for password, payment or one-time-code fields | Only between pressing Record and Stop, on the site of the tab you recorded | Your Dewee server, only when you press Save after reviewing the steps | Not stored; kept in the side panel's memory until you save or discard it |
| Page content of tabs an agent operates ("connected browser", off by default) | Only for tabs the agent opened on sites you granted, or the one tab you shared, while the grant is valid | Your Dewee server, so the agent can read and act on the page | Device id, grants, pause state and, on Dewee Cloud, when you accepted the browser-use policy in `chrome.storage.local`, filed under your profile, Dewee user id and workspace; tab list in `chrome.storage.session` |

Attaching the page never reads form fields, what you typed, passwords, hidden content, frames or your other tabs.

The connected browser never reads your other tabs. Password, payment and one-time-code field values are never read
out, and the agent cannot type into those fields. Actions that look like submit, publish, delete or payment ask you
first. You can pause, stop or revoke access in the side panel at any time.

## Permissions

- `sidePanel`: shows the extension in Chrome's side panel.
- `storage`: keeps the settings and data listed above.
- `identity`: opens the Dewee Cloud sign-in page.
- `alarms`: refreshes the pending-request badge and sign-in tokens in the background.
- `tabGroups`: names and colours the "Dewee AI" group that holds the tabs an agent opened, so you can see them on the tab strip.
- `activeTab`: lets the side panel see the address of the tab in front when you open Dewee, so it can offer "Let the agent use this tab". Nothing is read until you press it, unless you turned on "Attach the page you are viewing", which reads the visible text of that tab.
- `contextMenus`: adds one "Ask Dewee" entry to Chrome's right-click menu, only while Ask Dewee is on. Choosing it tells the page's Ask Dewee script to act on what you right-clicked; the permission itself reads nothing.
- `declarativeNetRequest`: while an agent may act in a tab, stops that tab from loading a page from a site you did not grant, so a link, form or redirect cannot send what the agent saw somewhere else. Chrome describes this permission as "Block content on any page"; the extension's rules name only tabs an agent is using and are removed when the grant ends, you pause or stop, or the browser closes. They block nothing in your other tabs, and they do not let the extension read your browsing.
- `scripting`: runs the extension's own bundled script, only in tabs an approved agent opened on sites you granted or the tab you shared, and
  in the page you chose to attach, and for the optional Ask Dewee button. The extension does not run code it receives from the network.
- Site access is optional and asked for one site at a time: your Dewee server, the sites you grant to the connected
  browser, a site you choose to always attach, and all `https` sites only if you turn on Ask Dewee.

## Your choices

- Sign out or remove a profile in Settings to delete its credential from the browser.
- Turn Ask Dewee, attaching the page and the connected browser on or off in Settings and the side panel; revoke a site grant at any time.
- Remove the page from a message before you send it, and remove a site you allowed for attaching in Settings.
- Remove the extension to delete everything it stored in the browser.
- To access or delete data held by the Dewee service, see the [Dewee privacy policy](https://dewee.sh/privacy).

## Limited use

The use of information received from Chrome APIs follows the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the
Limited Use requirements. Data is used only to provide the extension's features to you.

## Changes and contact

Changes to this policy are published in this file with a new date. Questions: hi@nextlevelbuilder.io or
[dewee.sh/contact](https://dewee.sh/contact).
