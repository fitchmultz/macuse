# Macuse browser extension privacy policy

Macuse connects a browser profile on your Mac to your local coding agent. Its single purpose is to let that agent find and work with tabs on your behalf, including pages where you’re signed in.

## What the extension can access

- **Open tabs.** When your agent asks for tabs, Macuse sends the local host the profile’s tab titles, URLs, tab and window identifiers, positions and which tabs are selected, frozen or discarded. This includes background tabs. The popup counts open web tabs locally. Macuse doesn’t read your browsing history.
- **Web pages.** When your agent requests a page action, Macuse can read text, links, tables, frame information, controls and form values on the target HTTP or HTTPS page. This can include private messages, account details or other sensitive information. Macuse can open, navigate and close tabs, click, fill forms, change selections and check the result. Sites receive actions and submitted information as they would if you used the page yourself.
- **File uploads.** Macuse doesn’t read local files automatically. When your agent requests an upload, Macuse reads the specified files and passes their names and contents to the chosen website’s file input. The site can upload them immediately, before you submit a form.
- **Custom scripts.** Only the unpacked edition supports custom JavaScript expressions when you enable user scripts in the browser. Those expressions can read or change page data and communicate with websites.

## Where data goes

The extension exchanges requests and results with the Macuse host on this Mac through the browser’s native messaging channel. The host passes them to your local agent. The extension and host don’t send page data to the developer or operate a developer server. There is no analytics or advertising service.

Your agent may include results in its conversation, save them in logs or send them to the model provider you use. That agent’s and provider’s settings and policies govern what they retain and how to delete it. The extension does not contact a model provider directly.

## Your controls

Access is on by default in each profile where you install the extension. Open the Macuse toolbar popup and switch off **Allow Macuse in this profile** to block new requests through this extension, including tab lists. This doesn’t undo actions, delete earlier results or control separate Mac automation tools. You can also restrict site access in the browser’s extension settings.

The extension stores only your access preference in local extension storage. Neither it nor the native messaging host keeps a history of page content or tab lists. Removing the extension clears its preference.

## Limited Use

Macuse’s use and transfer of information received from Google APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use), including the Limited Use requirements. Macuse uses this information only for the browser actions described above. The developer doesn’t sell it, share it with data brokers, use it for ad targeting or credit decisions, or have people review it.
