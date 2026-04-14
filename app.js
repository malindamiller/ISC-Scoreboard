const express = require('express')
const multer = require('multer')
const Anthropic = require('@anthropic-ai/sdk')
const Database = require('better-sqlite3')
const path = require('path')

const app = express()
const PORT = 3000

app.use(express.json())

const db = new Database(path.join(__dirname, 'tag_score.db'))
db.pragma('journal_mode = WAL')
db.exec(`
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    place INTEGER,
    dog_name TEXT,
    time_seconds REAL,
    faults REAL,
    score REAL,
    handler_name TEXT,
    level INTEGER,
    run_id TEXT,
    trial_id TEXT,
    date TEXT,
    height INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  )
`)
// add columns if they don't exist yet (for existing DBs)
try { db.exec('ALTER TABLE runs ADD COLUMN trial_id TEXT') } catch {}
try { db.exec('ALTER TABLE runs ADD COLUMN height INTEGER') } catch {}

db.exec(`
  CREATE TABLE IF NOT EXISTS roster (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    handler_name TEXT NOT NULL,
    dog_name TEXT NOT NULL,
    trial_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(handler_name, dog_name, trial_id)
  )
`)

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'text/csv', 'application/vnd.ms-excel']
    cb(null, allowed.includes(file.mimetype) || file.originalname.endsWith('.csv'))
  }
})

const apiKey = process.env.ANTHROPIC_API_KEY
console.log('API key present:', !!apiKey, 'length:', apiKey?.length)
const client = new Anthropic({ apiKey })

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'))
})

// Upload CSV roster: handler_name, dog_name columns
app.post('/roster', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' })
  }
  const { trial_id } = req.body
  if (!trial_id) {
    return res.status(400).json({ error: 'trial_id is required' })
  }

  const csv = req.file.buffer.toString('utf-8')
  const lines = csv.split(/\r?\n/).filter(line => line.trim())
  if (lines.length < 2) {
    return res.status(400).json({ error: 'CSV must have a header row and at least one data row' })
  }

  // Parse header to find column indices
  const header = lines[0].split(',').map(h => h.trim().toLowerCase())
  const handlerIdx = header.findIndex(h => h.includes('handler'))
  const dogIdx = header.findIndex(h => h.includes('dog'))
  if (handlerIdx === -1 || dogIdx === -1) {
    return res.status(400).json({ error: 'CSV must have columns containing "handler" and "dog"' })
  }

  const insert = db.prepare(
    'INSERT OR IGNORE INTO roster (handler_name, dog_name, trial_id) VALUES (?, ?, ?)'
  )
  const insertMany = db.transaction(rows => {
    let count = 0
    for (const row of rows) {
      const result = insert.run(row.handler_name, row.dog_name, trial_id)
      if (result.changes > 0) count++
    }
    return count
  })

  const dataRows = []
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.trim())
    const handler_name = cols[handlerIdx]
    const dog_name = cols[dogIdx]
    if (handler_name && dog_name) {
      dataRows.push({ handler_name, dog_name })
    }
  }

  if (dataRows.length === 0) {
    return res.status(400).json({ error: 'No valid rows found in CSV' })
  }

  const count = insertMany(dataRows)
  res.json({ imported: count, total: dataRows.length })
})

// Get roster for a trial
app.get('/roster/:trial_id', (req, res) => {
  const rows = db.prepare('SELECT handler_name, dog_name FROM roster WHERE trial_id = ?').all(req.params.trial_id)
  res.json(rows)
})

app.post('/analyze', upload.array('images', 20), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No images uploaded' })
  }

  const { run_id, level, trial_id } = req.body
  if (!run_id) {
    return res.status(400).json({ error: 'run_id is required' })
  }
  if (!['1', '2', '3'].includes(level)) {
    return res.status(400).json({ error: 'level must be 1, 2, or 3' })
  }
  if (!trial_id) {
    return res.status(400).json({ error: 'trial_id is required' })
  }

  try {
    const imageContent = req.files.map(file => ({
      type: 'image',
      source: {
        type: 'base64',
        media_type: file.mimetype,
        data: file.buffer.toString('base64'),
      },
    }))

    const message = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            ...imageContent,
            {
              type: 'text',
              text: `Extract the results table from this agility score sheet image. The image may contain multiple sections grouped by jump height (e.g. "20 inch", "16 inch", "12 inch"). Each section header shows the height in inches. Return ONLY a JSON array of objects with no markdown, no explanation. Each object must have these exact fields:
- place (integer, or null if not placed)
- dog_name (string — if the name starts with "P " followed by the real name, strip the "P " prefix. For example "P Sloane Ranger" should be "Sloane Ranger")
- time_seconds (number, the run time, or null if absent/NQ)
- faults (number, point faults/penalties, or null if absent/NQ)
- score (number, calculated as follows:
    - If the handler is marked Absent: 1000
    - If the result is NQ (non-qualifying): 100
    - Otherwise: time_seconds + faults)
- handler_name (string)
- height (integer, the jump height in inches from the section header, e.g. 4, 8, 12, 16, 20, 24)
- date (string, in YYYY-MM-DD format if visible, otherwise null)

Example: [{"place":1,"dog_name":"Rex","time_seconds":36.45,"faults":10,"score":46.45,"handler_name":"Jane Smith","height":20,"date":"2024-03-15"},{"place":null,"dog_name":"Spot","time_seconds":null,"faults":null,"score":100,"handler_name":"John Doe","height":20,"date":"2024-03-15"},{"place":null,"dog_name":"Buddy","time_seconds":null,"faults":null,"score":1000,"handler_name":"Jane Smith","height":12,"date":"2024-03-15"}]`,
            },
          ],
        },
      ],
    })

    const text = message.content[0].text.trim()
    let rows
    try {
      rows = JSON.parse(text)
    } catch {
      console.error('Claude response was not valid JSON:', text)
      return res.status(500).json({ error: 'Could not parse results from image', raw: text })
    }

    // Strip leading "P " prefix from dog names
    for (const row of rows) {
      if (row.dog_name && /^P\s+/i.test(row.dog_name)) {
        row.dog_name = row.dog_name.replace(/^P\s+/i, '')
      }
    }

    const insert = db.prepare(
      'INSERT INTO runs (place, dog_name, time_seconds, faults, score, handler_name, level, run_id, trial_id, date, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    // Update any existing 1000-score placeholder for this dog+run_id+level+trial_id
    const updatePlaceholder = db.prepare(
      'UPDATE runs SET place = ?, time_seconds = ?, faults = ?, score = ?, date = ?, height = ? WHERE dog_name = ? AND handler_name = ? AND run_id = ? AND level = ? AND trial_id = ? AND score = 1000'
    )
    // Insert placeholder for roster dogs not on the score sheet
    const insertPlaceholder = db.prepare(
      'INSERT INTO runs (place, dog_name, time_seconds, faults, score, handler_name, level, run_id, trial_id, date, height) VALUES (null, ?, null, null, 1000, ?, ?, ?, ?, null, null)'
    )

    const processAll = db.transaction(items => {
      // Build a set of dogs that appeared on the score sheet (by handler+dog key)
      const scoredKeys = new Set()
      for (const row of items) {
        const key = `${(row.handler_name || '').toLowerCase()}||${(row.dog_name || '').toLowerCase()}`
        scoredKeys.add(key)

        // Try to update an existing 1000 placeholder first
        const updated = updatePlaceholder.run(
          row.place, row.time_seconds, row.faults, row.score, row.date, row.height,
          row.dog_name, row.handler_name, run_id, level, trial_id
        )
        // If no placeholder existed, insert a new row
        if (updated.changes === 0) {
          insert.run(row.place, row.dog_name, row.time_seconds, row.faults, row.score, row.handler_name, level, run_id, trial_id, row.date, row.height)
        }
      }

      // Add 1000-score placeholders for roster dogs not on this score sheet
      const roster = db.prepare('SELECT handler_name, dog_name FROM roster WHERE trial_id = ?').all(trial_id)
      let placeholders = 0
      for (const entry of roster) {
        const key = `${entry.handler_name.toLowerCase()}||${entry.dog_name.toLowerCase()}`
        if (!scoredKeys.has(key)) {
          // Only insert if they don't already have a row for this run_id+level+trial_id
          const existing = db.prepare(
            'SELECT id FROM runs WHERE LOWER(dog_name) = LOWER(?) AND LOWER(handler_name) = LOWER(?) AND run_id = ? AND level = ? AND trial_id = ?'
          ).get(entry.dog_name, entry.handler_name, run_id, level, trial_id)
          if (!existing) {
            insertPlaceholder.run(entry.dog_name, entry.handler_name, level, run_id, trial_id)
            placeholders++
          }
        }
      }
      return placeholders
    })
    const placeholders = processAll(rows)

    res.json({ rows, placeholders })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Failed to analyze images: ' + err.message })
  }
})

// Create a run record
app.post('/runs', (req, res) => {
  const { handler_name, dog_name, level, run_id, score } = req.body
  if (!handler_name || !dog_name || !level || !run_id || score == null) {
    return res.status(400).json({ error: 'All fields are required: handler_name, dog_name, level, run_id, score' })
  }
  const stmt = db.prepare('INSERT INTO runs (handler_name, dog_name, level, run_id, score) VALUES (?, ?, ?, ?, ?)')
  const result = stmt.run(handler_name, dog_name, level, run_id, score)
  res.json({ id: result.lastInsertRowid })
})

// Get all runs
app.get('/runs', (req, res) => {
  const rows = db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all()
  res.json(rows)
})

// Get distinct trial IDs (from both runs and roster)
app.get('/trial-ids', (req, res) => {
  const fromRuns = db.prepare('SELECT DISTINCT trial_id FROM runs WHERE trial_id IS NOT NULL').all().map(r => r.trial_id)
  const fromRoster = db.prepare('SELECT DISTINCT trial_id FROM roster').all().map(r => r.trial_id)
  const all = [...new Set([...fromRuns, ...fromRoster])].sort()
  res.json(all)
})

// Scoreboard: handler+dog as rows, run_ids as columns, filtered by level and trial_id
// Returns two groups: large (height >= 20) and small (height <= 16)
app.get('/scoreboard', (req, res) => {
  const level = req.query.level || '1'
  const trial_id = req.query.trial_id
  if (!trial_id) {
    return res.json({ runIds: [], large: [], small: [] })
  }
  const rows = db.prepare('SELECT id, handler_name, dog_name, run_id, score, height FROM runs WHERE level = ? AND trial_id = ? ORDER BY run_id, score ASC').all(level, trial_id)
  const runIds = [...new Set(rows.map(r => r.run_id))].sort()

  function buildEntries(filtered) {
    const entryMap = {}
    for (const row of filtered) {
      const key = `${row.handler_name}||${row.dog_name}`
      if (!entryMap[key]) entryMap[key] = { handler_name: row.handler_name, dog_name: row.dog_name, scores: {}, ids: {} }
      const existing = entryMap[key].scores[row.run_id]
      if (existing == null || row.score < existing) {
        entryMap[key].scores[row.run_id] = row.score
        entryMap[key].ids[row.run_id] = row.id
      }
    }
    return Object.values(entryMap).sort((a, b) => {
      const totalA = Object.values(a.scores).reduce((sum, s) => sum + (s ?? 0), 0)
      const totalB = Object.values(b.scores).reduce((sum, s) => sum + (s ?? 0), 0)
      return totalA - totalB
    })
  }

  const large = buildEntries(rows.filter(r => r.height != null && r.height >= 20))
  const small = buildEntries(rows.filter(r => r.height != null && r.height <= 16))
  // Dogs with no height (placeholders from roster) go into both
  const noHeight = rows.filter(r => r.height == null)
  if (noHeight.length) {
    const nhEntries = buildEntries(noHeight)
    for (const e of nhEntries) {
      if (!large.find(l => l.handler_name === e.handler_name && l.dog_name === e.dog_name)) large.push(e)
      if (!small.find(s => s.handler_name === e.handler_name && s.dog_name === e.dog_name)) small.push(e)
    }
  }

  res.json({ runIds, large, small })
})

// Update a score by run ID
app.put('/runs/:id', (req, res) => {
  const { score } = req.body
  if (score == null || isNaN(score)) {
    return res.status(400).json({ error: 'Valid score is required' })
  }
  const result = db.prepare('UPDATE runs SET score = ? WHERE id = ?').run(score, req.params.id)
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Run not found' })
  }
  res.json({ success: true })
})

// Delete a run by ID
app.delete('/runs/:id', (req, res) => {
  const result = db.prepare('DELETE FROM runs WHERE id = ?').run(req.params.id)
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Run not found' })
  }
  res.json({ success: true })
})

// Get distinct dogs for a trial
app.get('/dogs', (req, res) => {
  const trial_id = req.query.trial_id
  if (!trial_id) return res.json([])
  const rows = db.prepare(
    'SELECT DISTINCT handler_name, dog_name FROM runs WHERE trial_id = ? ORDER BY dog_name, handler_name'
  ).all(trial_id)
  res.json(rows)
})

// Get all scores for a specific dog across all levels in a trial
app.get('/dog-scores', (req, res) => {
  const { trial_id, handler_name, dog_name } = req.query
  if (!trial_id || !handler_name || !dog_name) {
    return res.json({ levels: {} })
  }
  const rows = db.prepare(
    'SELECT level, run_id, score, height FROM runs WHERE trial_id = ? AND handler_name = ? AND dog_name = ? ORDER BY level, run_id, score ASC'
  ).all(trial_id, handler_name, dog_name)
  const runIds = [...new Set(rows.map(r => r.run_id))].sort()
  const levels = {}
  for (const row of rows) {
    const lvl = row.level
    if (!levels[lvl]) levels[lvl] = {}
    const existing = levels[lvl][row.run_id]
    if (existing == null || row.score < existing) {
      levels[lvl][row.run_id] = row.score
    }
  }
  res.json({ runIds, levels })
})

// Export scoreboard as CSV
app.get('/scoreboard/export', (req, res) => {
  const trial_id = req.query.trial_id
  if (!trial_id) {
    return res.status(400).json({ error: 'trial_id is required' })
  }

  function buildEntries(filtered) {
    const entryMap = {}
    for (const row of filtered) {
      const key = `${row.handler_name}||${row.dog_name}`
      if (!entryMap[key]) entryMap[key] = { handler_name: row.handler_name, dog_name: row.dog_name, scores: {} }
      const existing = entryMap[key].scores[row.run_id]
      if (existing == null || row.score < existing) {
        entryMap[key].scores[row.run_id] = row.score
      }
    }
    return Object.values(entryMap).sort((a, b) => {
      const totalA = Object.values(a.scores).reduce((sum, s) => sum + (s ?? 0), 0)
      const totalB = Object.values(b.scores).reduce((sum, s) => sum + (s ?? 0), 0)
      return totalA - totalB
    })
  }

  function entriesToCsv(entries, runIds) {
    const lines = []
    const header = ['Handler', 'Dog', ...runIds, 'Total']
    lines.push(header.join(','))
    for (const entry of entries) {
      let total = 0
      const scores = runIds.map(rid => {
        const s = entry.scores[rid]
        if (s != null) total += s
        return s ?? ''
      })
      const row = [
        '"' + entry.handler_name.replace(/"/g, '""') + '"',
        '"' + entry.dog_name.replace(/"/g, '""') + '"',
        ...scores,
        Math.round(total * 100) / 100
      ]
      lines.push(row.join(','))
    }
    return lines.join('\n')
  }

  let csv = ''
  for (const level of ['1', '2', '3']) {
    const rows = db.prepare('SELECT handler_name, dog_name, run_id, score, height FROM runs WHERE level = ? AND trial_id = ? ORDER BY run_id, score ASC').all(level, trial_id)
    if (rows.length === 0) continue
    const runIds = [...new Set(rows.map(r => r.run_id))].sort()

    const large = buildEntries(rows.filter(r => r.height != null && r.height >= 20))
    const small = buildEntries(rows.filter(r => r.height != null && r.height <= 16))
    const noHeight = rows.filter(r => r.height == null)
    if (noHeight.length) {
      const nhEntries = buildEntries(noHeight)
      for (const e of nhEntries) {
        if (!large.find(l => l.handler_name === e.handler_name && l.dog_name === e.dog_name)) large.push(e)
        if (!small.find(s => s.handler_name === e.handler_name && s.dog_name === e.dog_name)) small.push(e)
      }
    }

    if (large.length) {
      csv += `Level ${level} - Large/Intermediate (20"+)\n`
      csv += entriesToCsv(large, runIds) + '\n\n'
    }
    if (small.length) {
      csv += `Level ${level} - Small/Intermediate (4"-16")\n`
      csv += entriesToCsv(small, runIds) + '\n\n'
    }
  }

  if (!csv) {
    return res.status(404).json({ error: 'No data for this trial' })
  }

  res.setHeader('Content-Type', 'text/csv')
  res.setHeader('Content-Disposition', `attachment; filename="${trial_id}_scoreboard.csv"`)
  res.send(csv)
})

// Get runs by run_id
app.get('/runs/:run_id', (req, res) => {
  const rows = db.prepare('SELECT * FROM runs WHERE run_id = ? ORDER BY created_at DESC').all(req.params.run_id)
  res.json(rows)
})

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`)
})
