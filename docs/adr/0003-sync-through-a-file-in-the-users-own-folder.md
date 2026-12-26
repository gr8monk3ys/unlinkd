# Sync through one encrypted file in a folder the user already syncs

Optional sync keeps a single file, `unlinkd-sync.json`, in a folder the user picks, normally one their own iCloud Drive, Dropbox, Nextcloud or Syncthing app copies between devices. We chose this over calling WebDAV, S3/R2 or a vendor API from the page because each of those needs `connect-src` opened to any host in the CSP (today it allows only Have I Been Pwned), a stored storage credential, and CORS headers most WebDAV servers do not send. The cost is reach: only Chromium browsers let a page keep access to a folder, so Firefox, Safari and phones still move backups by hand.

The file is a whole backup inside one more AES-256-GCM envelope with a scrypt key from the vault passphrase, the same construction as the vault. The outer envelope is what stops the storage from pairing an old vault with a new audit log or dropping evidence. Every write names the revisions it replaces, so a device can tell a newer file from a real conflict or an old copy put back. Nothing merges and nothing is replaced unasked: the user picks a side and the other is downloaded as a backup.

The storage provider still learns that the file exists, its size and when it changes, and can delete it or put back an old copy. A device that has synced before notices an old copy; one syncing for the first time cannot.
