    // ---- Connecting a Google account: the quick way (OAuth Worker) or with your own client ----------------
    // connectWith runs one sign-in from the account menu. Usually it's on its own (the menu's buttons); when an
    // upload or the picker needed an account first, it's answering that call (signInWaiters): it then leaves
    // `busy` to the upload, backing out of one way returns to the choice, and success hands the account over.
    async function connectWith(method) {
      const answering = signInWaiters.length > 0
      if (busy && !answering) return
      if (method === 'own' && !oauthClient) { openOwnClientSettings(); return }
      if (!answering) { busy = true; updateButton() }
      refreshAccountLabel()
      let connected = false
      try {
        const data = method === 'own' ? await ownClientGrant() : await workerGrant()
        await adoptGrant(data, method === 'own' ? 'own' : '')
        connected = true
        if (!answering) setDriveStatus('', '')
      } catch (error) {
        if (error && error.cancelled) {
          // Backing out of one way goes back to the choice of ways (or, from "Edit Client ID & secret", to the fields).
          if (error.openSettings) openOwnClientSettings()
          else { drawerMode = null; openAccountMenu('list') }
          setDriveStatus(signInWaiters.length ? 'busy' : '', signInWaiters.length ? CHOOSE_SIGN_IN_TEXT : (error.userMessage || ''))
        } else if (method === 'own' && error && error.oauthError === 'invalid_client') {
          // Google doesn't accept the saved client: straight to the fields to fix it.
          openOwnClientSettings('Google rejected this Client ID or secret. Check both for typos, then Save.')
          if (!signInWaiters.length) setDriveStatus('', '')
        } else {
          console.error(LOG, 'Google sign-in failed', error)
          showDrawer(null)
          if (signInWaiters.length) settleSignInWaiters(error)
          else failDrive(friendlyDriveMessage(error))
        }
      } finally {
        if (!answering) { busy = false; updateButton() }
        refreshAccountLabel()
        if (connected && tokens) {
          showDrawer(null)
          if (signInWaiters.length) settleSignInWaiters(null)
          else flashDriveStatus(tokens.account ? `Connected as ${tokens.account}` : 'Connected to Google Drive', 3500)
        }
      }
    }

    // A Drive call found no account (or its sign-in ran out and couldn't be renewed): open the account menu
    // on the two ways to connect, and carry on once either one has connected an account. Closing the menu
    // without connecting cancels the call.
    const CHOOSE_SIGN_IN_TEXT = 'Choose how to connect Google Drive…'
    function interactiveSignIn() {
      return new Promise((resolve, reject) => {
        signInWaiters.push({ resolve, reject })
        if (!MENU_MODES.includes(drawerMode)) openAccountMenu('list')
        setDriveStatus('busy', CHOOSE_SIGN_IN_TEXT)
        refreshAccountLabel()
      })
    }
    function settleSignInWaiters(error) {
      const waiting = signInWaiters
      signInWaiters = []
      for (const waiter of waiting) { if (error) waiter.reject(error); else waiter.resolve() }
      refreshAccountLabel()
    }
    // The menu was closed while a Drive call was waiting for an account.
    function abandonSignInChoice() {
      if (!signInWaiters.length) return
      const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
      cancelled.cancelled = true
      settleSignInWaiters(cancelled)
    }

    connectButton.addEventListener('click', () => { void connectWith('worker') })
    authCancel.addEventListener('click', () => cancelSignIn())

    let oauthCancelRequested = false
    let oauthRequestController = null
    let oauthWake = null // ends the wait between polls early, so Cancel takes effect at once
    function cancelSignIn() {
      oauthCancelRequested = true
      if (oauthRequestController) oauthRequestController.abort()
      if (oauthWake) oauthWake()
      setAuthError('')
      drawerMode = null
      openAccountMenu('list')
    }

    driveOpenFolder.addEventListener('click', (event) => {
      event.preventDefault()
      if (driveOpenFolder.dataset.url) post({ type: 'open-url', url: driveOpenFolder.dataset.url })
    })
    authLink.addEventListener('click', (event) => {
      event.preventDefault()
      if (authLink.dataset.url) post({ type: 'open-url', url: authLink.dataset.url })
    })

    function parseDriveFolderId(rawValue) {
      const value = String(rawValue || '').trim()
      if (!value) return null
      let match = value.match(/\/folders\/([A-Za-z0-9_-]{10,})/)
      if (match) return match[1]
      match = value.match(/[?&#]id=([A-Za-z0-9_-]{10,})/)
      if (match) return match[1]
      if (/^[A-Za-z0-9_-]{19,}$/.test(value)) return value
      return null
    }

    async function workerRequest(path, options = {}) {
      const response = await fetch(`${OAUTH_WORKER_URL}${path}`, options)
      let data
      try {
        data = await response.json()
      } catch {
        throw new DriveError('OAuth service returned an invalid response', 'Could not connect to Google. Please try again.', response.status)
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new DriveError('OAuth service returned an invalid response', 'Could not connect to Google. Please try again.', response.status)
      }
      if (!response.ok) {
        const detail = data.message || data.error || `OAuth service error (${response.status})`
        const error = new DriveError(detail, data.message || 'Could not connect to Google. Please try again.', response.status)
        error.oauthError = data.error || ''
        throw error
      }
      return data
    }

    // Signs in through the OAuth Worker. Returns the token response; adoptGrant turns it into an account.
    async function workerGrant() {
      oauthCancelRequested = false
      setAuthError('')
      showDrawer('auth')
      setDriveStatus('busy', 'Starting secure Google sign-in…')
      let transaction
      let data
      try {
        oauthRequestController = new AbortController()
        try {
          transaction = await workerRequest('/oauth/init', { method: 'POST', signal: oauthRequestController.signal })
        } catch (error) {
          if (oauthCancelRequested) {
            const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
            cancelled.cancelled = true
            throw cancelled
          }
          throw error
        } finally {
          oauthRequestController = null
        }
        if (oauthCancelRequested) {
          const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
          cancelled.cancelled = true
          throw cancelled
        }
        if (!transaction.writeKey || !transaction.readKey || !transaction.startUrl) {
          throw new DriveError('OAuth service returned an incomplete session', 'Could not start Google sign-in. Please try again.')
        }
        const startUrl = new URL(transaction.startUrl)
        if (startUrl.protocol !== 'https:') {
          throw new DriveError('OAuth service returned an insecure sign-in URL', 'Could not start Google sign-in. Please try again.')
        }
        authLink.dataset.url = startUrl.href
        authLink.href = startUrl.href
        post({ type: 'open-url', url: startUrl.href })
        setDriveStatus('busy', 'Waiting for Google sign-in…')
        const deadline = Date.now() + AUTH_TIMEOUT_MS
        while (Date.now() < deadline) {
          if (oauthCancelRequested) {
            const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
            cancelled.cancelled = true
            throw cancelled
          }
          await new Promise((resolve) => { oauthWake = resolve; setTimeout(resolve, 1800) })
          oauthWake = null
          if (oauthCancelRequested) {
            const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
            cancelled.cancelled = true
            throw cancelled
          }
          oauthRequestController = new AbortController()
          try {
            data = await workerRequest(`/oauth/poll?read=${encodeURIComponent(transaction.readKey)}`, { signal: oauthRequestController.signal })
          } catch (error) {
            if (oauthCancelRequested) {
              const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
              cancelled.cancelled = true
              throw cancelled
            }
            throw error
          } finally {
            oauthRequestController = null
          }
          if (data.status === 'complete') break
          if (data.status === 'cancelled' || data.status === 'canceled') {
            const cancelled = new DriveError('Google sign-in was cancelled', 'Google sign-in was cancelled.')
            cancelled.cancelled = true
            throw cancelled
          }
          if (data.status === 'denied') {
            throw new DriveError(data.message || 'Google access was denied', data.message || 'Google access was denied. Please try again.')
          }
          if (data.status === 'failed' || data.status === 'expired') {
            throw new DriveError(data.message || 'Google sign-in expired', data.message || 'Google sign-in expired. Please try again.')
          }
          if (data.status === 'error') {
            throw new DriveError(data.message || 'Google sign-in failed', data.message || 'Google sign-in failed. Please try again.')
          }
          if (!data.status) {
            throw new DriveError(`Unexpected OAuth status: ${data.status || 'missing'}`, 'Google sign-in returned an unexpected response. Please try again.')
          }
          data = null
        }
        if (!data || data.status !== 'complete') {
          throw new DriveError('Google sign-in timed out', 'Google sign-in timed out. Please try again.')
        }
        if (!data.access_token) {
          throw new DriveError('OAuth response did not contain an access token', 'Google sign-in did not return an access token. Please try again.')
        }
      } catch (error) {
        if (oauthCancelRequested && !(error && error.cancelled)) {
          const cancelled = new DriveError('Sign-in cancelled', 'Sign-in cancelled.')
          cancelled.cancelled = true
          throw cancelled
        }
        if (error && !error.cancelled) setAuthError(friendlyDriveMessage(error))
        throw error
      }
      return data
    }

    // A finished sign-in, either way, becomes the active account. via: 'own' for your own client, '' for the Worker.
    async function adoptGrant(data, via) {
      if (!data || !data.access_token) throw new DriveError('OAuth response did not contain an access token', 'Google sign-in did not return an access token. Please try again.')
      showDrawer(null)
      setDriveStatus('busy', 'Connecting to Google Drive…')
      tokens = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || null,
        expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        account: null,
      }
      if (via) tokens.via = via
      try {
        const about = await fetch(`${DRIVE_API}/about?fields=user(emailAddress,photoLink)`, { headers: { Authorization: `Bearer ${tokens.accessToken}` } })
        if (about.ok) {
          const user = (await about.json()).user || {}
          tokens.account = user.emailAddress || null
          tokens.photo = user.photoLink || null
        }
      } catch (error) {
        console.warn(LOG, 'Could not read the connected account', error)
      }
      const prior = accounts.find((entry) => entry !== tokens && tokens.account && entry.account === tokens.account)
      if (prior) { // same account signing in again: replace its entry
        // Its old refresh token only helps if it came from the same client.
        if (!tokens.refreshToken && (prior.via || '') === (tokens.via || '')) tokens.refreshToken = prior.refreshToken
        accounts = accounts.filter((entry) => entry !== prior)
      }
      saveTokens()
      console.log(LOG, 'Connected to Google Drive', via === 'own' ? 'with your own client' : 'through the OAuth Worker', tokens.account || '')
    }

    // One refresh at a time per account: the picker fires its folder and file listings together, and a
    // 401 on both used to start two refreshes. The result is written to the account object the refresh
    // was started for — `tokens` can point at a different account by the time the Worker answers (the
    // person switched accounts meanwhile), and writing there would have handed account A's new token to B.
    let refreshInFlight = null // { account, promise }
    function refreshAccessToken() {
      const account = tokens
      if (!account || !account.refreshToken) return Promise.reject(new DriveError('No refresh token', 'Please reconnect Google Drive.'))
      if (refreshInFlight && refreshInFlight.account === account) return refreshInFlight.promise
      const promise = (async () => {
        try {
          const data = await refreshGrant(account)
          Object.assign(account, {
            accessToken: data.access_token,
            expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
          })
          saveTokens()
          console.log(LOG, 'Access token refreshed')
        } finally {
          if (refreshInFlight && refreshInFlight.promise === promise) refreshInFlight = null
        }
      })()
      refreshInFlight = { account, promise }
      return promise
    }

    // A new access token for this account, from whichever client issued it.
    async function refreshGrant(entry) {
      let data
      if (entry.via === 'own') {
        if (!oauthClient) throw new DriveError('No OAuth client for this account', 'Add your Client ID and secret again to use this account.', 400)
        data = await tokenRequest({ refresh_token: entry.refreshToken, client_id: oauthClient.clientId, client_secret: oauthClient.clientSecret, grant_type: 'refresh_token' })
      } else {
        data = await workerRequest('/oauth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: entry.refreshToken }),
        })
      }
      if (!data.access_token) throw new DriveError('OAuth refresh response did not contain an access token', 'Google Drive needs to reconnect. Please try again.')
      return data
    }

    async function ensureAccessToken(forceRefresh) {
      if (tokens && tokens.accessToken && !forceRefresh && Date.now() < tokens.expiresAt - 60000) return tokens.accessToken
      if (tokens && tokens.refreshToken) {
        try {
          await refreshAccessToken()
          return tokens.accessToken
        } catch (error) {
          console.warn(LOG, 'Token refresh failed, signing in again', error)
          if (error instanceof DriveError && error.status && error.status < 500) {
            accounts = accounts.filter((entry) => entry !== tokens)
            tokens = null
            saveTokens()
          } else {
            throw error
          }
        }
      }
      // Several Drive calls can hit an expired session in the same tick (the picker lists folders and
      // files together). They all wait on one sign-in instead of each opening its own browser tab and
      // poll loop — the extra loops never completed, which left the picker on "Loading…" for minutes.
      if (!signInInFlight) {
        signInInFlight = interactiveSignIn().then(() => {
          if (!busy) setDriveStatus('', idleStatusText()) // the "Choose how to connect…" line is done with
        }, (error) => {
          // A sign-in started by a picker/download/share call has no caller resetting the status line (the
          // upload flow does its own), so the spinner stayed on after Cancel. An upload in progress keeps its own line.
          if (!busy) {
            if (error && error.cancelled) setDriveStatus('', 'Sign-in cancelled.')
            else failDrive(friendlyDriveMessage(error))
          }
          throw error
        }).finally(() => { signInInFlight = null })
      }
      await signInInFlight
      return tokens.accessToken
    }
    let signInInFlight = null

    async function driveFetch(url, init, allowRetry = true) {
      const token = await ensureAccessToken()
      const options = Object.assign({}, init || {})
      options.headers = Object.assign({}, options.headers || {}, { Authorization: `Bearer ${token}` })
      if (uploadRun && !options.signal) options.signal = uploadRun.controller.signal
      const response = await fetch(url, options)
      if (response.status === 401 && allowRetry && tokens && tokens.refreshToken) {
        console.warn(LOG, 'Drive returned 401, refreshing token and retrying once')
        await ensureAccessToken(true)
        return driveFetch(url, init, false)
      }
      return response
    }

    async function driveError(response, action) {
      let detail = ''
      let reason = ''
      try {
        const body = (await response.json()).error || {}
        detail = JSON.stringify(body)
        reason = String((body.errors && body.errors[0] && body.errors[0].reason) || body.status || '')
      } catch { /* no JSON body */ }
      const message = `Google Drive ${action} failed (${response.status}) ${detail}`
      const aboutFolder = /upload|folder/i.test(action) // the upload flow and folder lookups talk about "this folder"; everything else is a file action
      if (response.status === 404) return new DriveError(message, aboutFolder ? 'Folder not found — check the link and that you have access to it.' : 'That item wasn’t found in Drive — it may have been moved or deleted.', 404)
      // Drive reports a full account and rate limiting as 403 too; neither is a permission problem, and
      // a 401 that got this far could not be refreshed, so it's the session that needs renewing.
      if (response.status === 401) return new DriveError(message, 'Your Google sign-in has expired. Please reconnect the account.', 401)
      if (/storageQuotaExceeded/i.test(reason)) return new DriveError(message, 'Your Google Drive storage is full.', response.status)
      if (response.status === 429 || /rateLimitExceeded|userRateLimitExceeded/i.test(reason)) return new DriveError(message, 'Google Drive is busy right now. Please try again in a moment.', response.status)
      if (response.status === 403) return new DriveError(message, aboutFolder ? 'You don’t have permission to add files to this folder.' : 'You don’t have permission to do that in Google Drive.', 403)
      return new DriveError(message, aboutFolder ? 'Upload failed — please check the Drive link and permissions.' : `Google Drive couldn’t complete that (error ${response.status}). Please try again.`, response.status)
    }

    async function verifyFolder(folderId) {
      const response = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,capabilities/canAddChildren&supportsAllDrives=true`)
      if (!response.ok) throw await driveError(response, 'folder lookup')
      const folder = await response.json()
      if (folder.mimeType !== 'application/vnd.google-apps.folder') {
        throw new DriveError(`Target ${folderId} is ${folder.mimeType}, not a folder`, 'That link points to a file, not a folder.')
      }
      if (folder.capabilities && folder.capabilities.canAddChildren === false) {
        throw new DriveError(`No canAddChildren on ${folderId}`, 'You don’t have permission to add files to this folder.', 403)
      }
      return folder
    }

    // Files already in the folder, newest first per name, so re-uploads replace instead of duplicating.
    async function listFolderFiles(folderId) {
      const query = encodeURIComponent(`'${folderId}' in parents and trashed = false`)
      const response = await driveFetch(`${DRIVE_API}/files?q=${query}&fields=files(id,name)&pageSize=1000&orderBy=modifiedTime%20desc&supportsAllDrives=true&includeItemsFromAllDrives=true`)
      if (!response.ok) throw await driveError(response, 'folder listing')
      // Keyed case-insensitively: "test.pdf" replaces "Test.pdf" (and keeps that spelling).
      const byName = new Map()
      for (const entry of ((await response.json()).files || [])) {
        const key = entry.name.toLowerCase()
        if (!byName.has(key)) byName.set(key, [])
        byName.get(key).push({ id: entry.id, name: entry.name })
      }
      return byName
    }

    async function trashFile(fileId) {
      const response = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ trashed: true }),
      })
      if (!response.ok) console.warn(LOG, `Could not move duplicate ${fileId} to the bin (${response.status})`)
    }

    // Creates the file in the folder, or — when existingId is given — overwrites that file
    // in place so its ID, links and version history are kept.
    async function uploadFile(file, folderId, existing) {
      const existingId = existing ? existing.id : null
      const metadata = JSON.stringify(existingId
        ? { name: existing.name, mimeType: file.mime } // keep the spelling already in Drive
        : { name: file.name, parents: [folderId], mimeType: file.mime })
      const method = existingId ? 'PATCH' : 'POST'
      const target = existingId ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingId)}` : DRIVE_UPLOAD_API
      const start = await driveFetch(`${target}?uploadType=resumable&supportsAllDrives=true`, {
        method,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': file.mime,
          'X-Upload-Content-Length': String(file.bytes.length),
        },
        body: metadata,
      })
      if (!start.ok) throw await driveError(start, 'upload start')
      const sessionUrl = start.headers.get('Location')
      if (sessionUrl) {
        console.log(LOG, `${existingId ? 'Replacing' : 'Uploading'} ${file.name} (${file.bytes.length} bytes)`)
        const put = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Type': file.mime }, body: file.bytes, signal: uploadRun ? uploadRun.controller.signal : undefined })
        if (!put.ok) throw await driveError(put, 'upload')
        return put.json()
      }
      // The session URL header was not exposed to this iframe; fall back to a single
      // multipart request, which Drive caps at 5 MB.
      console.warn(LOG, `Resumable session URL unavailable, using multipart upload for ${file.name}`)
      if (file.bytes.length > MULTIPART_LIMIT) {
        throw new DriveError(`${file.name} exceeds the multipart limit`, `${file.name} is larger than 5 MB and could not be uploaded from here.`)
      }
      const boundary = `smexporter_${randomString(20)}`
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${file.mime}\r\n\r\n`,
        file.bytes,
        `\r\n--${boundary}--`,
      ])
      const response = await driveFetch(`${target}?uploadType=multipart&supportsAllDrives=true`, {
        method,
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      })
      if (!response.ok) throw await driveError(response, 'multipart upload')
      return response.json()
    }

    // Asks the sandbox to render the selected frames (same export path as EXPORT)
    // and resolves with the generated files once export-ready arrives.
    function renderFilesForUpload() {
      return new Promise((resolve, reject) => {
        pendingExport = { resolve, reject }
        post({ type: 'export', options: exportOptions() })
      })
    }

    function friendlyDriveMessage(error) {
      if (error instanceof DriveError && error.userMessage) return error.userMessage
      if (error instanceof TypeError) return 'Couldn’t reach Google Drive — check your connection and try again.'
      return 'Upload failed — please check the Drive link and permissions.'
    }

    // ---- Cancelling an upload ------------------------------------------------------------------
    function uploadCancelledError() {
      const error = new DriveError('Upload cancelled by user', '')
      error.cancelled = true
      return error
    }

    function throwIfUploadCancelled() {
      if (uploadRun && uploadRun.cancelled) throw uploadCancelledError()
    }

    // Shared by uploads, downloads and canvas placement — they use the one "Cancel" control next to the status line.
    function showUploadCancel(visible) {
      driveCancel.hidden = !visible
      syncHeight()
    }

    function uploadCancelledMessage() {
      const done = uploadRun ? uploadRun.uploaded : 0
      const total = uploadRun ? uploadRun.total : 0
      if (!done) return 'Cancelled. Nothing was uploaded.'
      return `Cancelled. ${done} of ${total} file${total === 1 ? '' : 's'} already uploaded.`
    }

    // ---- Cancelling a download ------------------------------------------------------------------
    function downloadCancelledError() {
      const error = new DriveError('Download cancelled by user', '')
      error.cancelled = true
      return error
    }

    function throwIfDownloadCancelled() {
      if (downloadRun && downloadRun.cancelled) throw downloadCancelledError()
    }

    // Stops at once if a Drive request is in flight. While frames are still being rendered in Figma
    // (which can't be interrupted) it waits for that render to finish and then stops.
    driveCancel.addEventListener('click', () => {
      if (uploadRun && !uploadRun.cancelled) {
        uploadRun.cancelled = true
        showUploadCancel(false)
        setDriveStatus('busy', 'Cancelling...')
        uploadRun.controller.abort()
      } else if (downloadRun && !downloadRun.cancelled) {
        downloadRun.cancelled = true
        showUploadCancel(false)
        setDriveStatus('busy', 'Cancelling...')
        downloadRun.controller.abort()
      } else if (canvasPlaceRun && !canvasPlaceRun.cancelled) {
        canvasPlaceRun.cancelled = true
        showUploadCancel(false)
        setDriveStatus('busy', 'Cancelling...')
        canvasPlaceRun.controller.abort()
      }
    })

    async function startDriveUpload(folderOverride) {
      if (busy) return
      if (selectedCount === 0) { failDrive('Select frames to upload.'); return }
      if (!anyFormatSelected()) { failDrive('Choose at least one format to upload.'); return }
      const folderId = folderOverride || parseDriveFolderId(driveUrlInput.value)
      if (!folderId) {
        failDrive('That doesn’t look like a Google Drive folder link.')
        driveUrlInput.focus()
        return
      }
      busy = true
      activeDestination = 'drive'
      uploadRun = { cancelled: false, controller: new AbortController(), uploaded: 0, total: 0 }
      const signature = uploadSignature() // what this upload is made of
      hideTooltip()
      updateButton()
      setButtonState('', 'Export')
      try {
        setDriveStatus('busy', 'Connecting to Google Drive...')
        await ensureAccessToken()
        showUploadCancel(true) // signed in: from here on the upload can be cancelled from the status line
        throwIfUploadCancelled()
        const folder = await verifyFolder(folderId)
        uploadRun.folderUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(folder.id)}`
        saveLastFolder(folder.id, folder.name)
        throwIfUploadCancelled()
        console.log(LOG, `Uploading to folder "${folder.name}" (${folder.id})`)
        setDriveStatus('busy', 'Preparing files...')
        const files = await renderFilesForUpload()
        uploadRun.total = files.length
        throwIfUploadCancelled()
        const existing = await listFolderFiles(folder.id)
        let replaced = 0
        const uploadedIds = [] // so the drawer can flash exactly the files that just landed, see revealUploadedFiles
        for (let index = 0; index < files.length; index += 1) {
          throwIfUploadCancelled()
          const file = files[index]
          const matches = existing.get(file.name.toLowerCase()) || []
          setDriveStatus('busy', `${matches.length ? 'Replacing' : 'Uploading'} ${index + 1} of ${files.length}...`)
          const uploaded = await uploadFile(file, folder.id, matches[0])
          if (uploaded && uploaded.id) uploadedIds.push(uploaded.id)
          uploadRun.uploaded += 1
          if (matches.length) replaced += 1
          for (const duplicate of matches.slice(1)) { // older duplicates → bin
            try { await trashFile(duplicate.id) } catch (error) { if (!uploadRun.cancelled) throw error }
          }
        }
        setDriveStatus('success', `Uploaded to “${folder.name}”`, `https://drive.google.com/drive/folders/${encodeURIComponent(folder.id)}`)
        uploadedKey = signature
        dropStaleTick() // if the options were changed mid-upload, the tick would already be untrue
        void revealUploadedFiles(folder, uploadedIds)
        console.log(LOG, `Upload complete: ${files.length} files, ${replaced} replaced`)
      } catch (error) {
        const stoppedByUser = Boolean(uploadRun && uploadRun.cancelled)
        if (stoppedByUser) console.log(LOG, 'Upload cancelled'); else if (error && error.cancelled) console.log(LOG, 'Sign-in cancelled'); else console.error(LOG, 'Google Drive upload failed', error)
        if (stoppedByUser) {
          setDriveStatus('', uploadCancelledMessage(), uploadRun.uploaded ? uploadRun.folderUrl : '')
        } else if (error && error.cancelled) {
          setDriveStatus('', error.userMessage || '') // cancelling is a choice, not an error
        } else {
          failDrive(friendlyDriveMessage(error))
        }
      } finally {
        pendingExport = null
        showUploadCancel(false)
        uploadRun = null
        if (MENU_MODES.includes(drawerMode)) showDrawer(null) // never leave a sign-in panel stranded open
        busy = false
        activeDestination = 'download'
        setButtonState('', 'Export') // the EXPORT button never keeps a busy look after an upload
        updateButton()
        setTimeout(() => uploadPill.classList.remove('is-error'), 1800) // the tick stays: see dropStaleTick
      }
    }

    // After an upload finishes, open (or refresh) the picker drawer on the destination folder and flash
    // the tiles that just landed there — rather than the upload finishing invisibly behind a closed
    // drawer (or a drawer that was already open getting yanked shut the moment the upload began), with no
    // way to see which files actually went up. Shared by both the drawer's own "Upload here" and pasting
    // a folder link into the link field and hitting EXPORT, since both end up here through the same
    // startDriveUpload. A move already in progress is left alone rather than hijacked out from under it.
    async function revealUploadedFiles(folder, fileIds) {
      if (!fileIds.length || pickerMove) return
      // "Upload here" uploads to a folder already on the path, so keep the path up to it and Back goes up
      // one level. A pasted link to some other folder opens that folder on its own, as before.
      const onPath = pickerStack.findIndex((entry) => entry.id === folder.id)
      if (onPath >= 0) {
        if (onPath < pickerStack.length - 1) { pickerStack = pickerStack.slice(0, onPath + 1); pickerRedoStack = [] }
      } else {
        pickerTab = 'mine'
        pickerStack = [{ id: folder.id, name: folder.name }]
        pickerRedoStack = []
      }
      pickerSearch.value = ''
      showDrawer('picker')
      await renderPicker()
      for (const id of fileIds) {
        const el = elById.get(id)
        if (el) el.classList.add('is-flash')
      }
    }
