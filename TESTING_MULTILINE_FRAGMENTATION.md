# Testing Multi-Line Fragmentation Feature

This guide explains how to test the new Kitaboo-style multi-line paragraph highlighting feature.

## Prerequisites

1. **Backend running**: Ensure your Node.js backend is running (usually on port 8081)
2. **Frontend running**: Ensure your React frontend is running (usually on port 3000)
3. **PDF with multi-line paragraphs**: You need a PDF that has paragraphs that wrap across multiple lines

## Testing Steps

### Step 1: Open Kitaboo Zoning Studio

1. Navigate to: `http://localhost:3000/kitaboo-studio/{pdfId}`
   - Replace `{pdfId}` with an actual PDF ID from your database
   - Or upload a new PDF first and get its ID

2. The page will automatically:
   - Process the PDF (Phase 1: convert to WebP)
   - Run automated zoning (Phase 2: Gemini detects zones)
   - Display the first page with detected zones

### Step 2: Find a Multi-Line Paragraph

1. Look for a text zone that contains a paragraph that wraps across multiple lines
   - The zone should have a height (`h`) that's significantly larger than a single line
   - The zone should contain multiple sentences or a long sentence

2. **Visual Check**: The zone rectangle should cover text that spans 2+ lines

### Step 3: Split by Word Level

1. **Select the multi-line zone** by clicking on it (it should highlight)

2. **Set Sync Level to "Word"**:
   - Look for the sync level selector (should show "word" or "sentence")
   - Ensure it's set to "word"

3. **Click "Draw at selected level"** button (or similar button that triggers splitting)

4. **Wait for processing** (should be fast, ~1-10 seconds for proportional mode)

### Step 4: Verify Line Fragmentation

After splitting, you should see:

1. **Multiple smaller zones** instead of one large zone
   - Each line of the paragraph should have its own zone
   - Zones should be positioned at different Y coordinates (stacked vertically)

2. **Check zone properties** (in browser console or UI):
   ```javascript
   // Each fragment should have:
   {
     id: "originalZoneId_frag0",  // First line
     isLineFragment: true,
     baseZoneId: "originalZoneId",
     lineIndex: 0,
     totalLines: 2,  // or 3, 4, etc.
     x: <left margin>,
     y: <line 1 y position>,
     w: <shrink-wrapped width>,  // Should be less than original zone width
     h: <line height>
   }
   {
     id: "originalZoneId_frag1",  // Second line
     isLineFragment: true,
     baseZoneId: "originalZoneId",
     lineIndex: 1,
     x: <left margin>,  // Wrapped lines start at left margin
     y: <line 2 y position>,  // Should be below line 1
     w: <shrink-wrapped width>,
     h: <line height>
   }
   ```

3. **Visual verification**:
   - First line fragment: starts at original zone's X position
   - Subsequent lines: start at left margin (zone.x)
   - Each fragment width should be "shrink-wrapped" (only covers actual text, not full zone width)

### Step 5: Save and Publish

1. **Save the zones**:
   - Click "Save Current Page" button
   - This persists the line fragments to the database

2. **Publish FXL EPUB**:
   - Click "Export FXL EPUB 3" button
   - Select "word" as sync level
   - Wait for EPUB generation (may take 1-5 minutes depending on page count)

### Step 6: Test in EPUB Reader

1. **Open the generated EPUB** in Thorium Reader (or another EPUB 3 reader with media overlay support)

2. **Enable read-aloud**:
   - Start the audio playback
   - The text should highlight as it's read

3. **Verify multi-line highlighting**:
   - When a multi-line sentence is read, **all line fragments should highlight simultaneously**
   - The yellow highlight should appear only over the text (not empty space)
   - Each line should have a tight, shrink-wrapped highlight box

4. **Visual check**:
   - The highlight should look like a "marker" effect (yellow stain on the background image)
   - No large rectangular blocks covering empty space
   - Each line gets its own highlight box that matches the text width

## Debugging & Verification

### Check Backend Logs

Look for console output like:
```
[KitabooFXL] Split zones by level: word
[KitabooFXL] Created line fragments for zone: originalZoneId
```

### Inspect Generated XHTML

After publishing, check the generated EPUB:
1. Unzip the `.epub` file (it's a ZIP archive)
2. Open `EPUB/page1.xhtml` (or relevant page)
3. Look for line fragments:
   ```xml
   <span id="zoneId_frag0" class="smil-target kitaboo-atomic-wrap" 
         data-base-id="zoneId" data-line-index="0" ...>
   <span class="visible-word">First line text</span>
   
   <span id="zoneId_frag1" class="smil-target kitaboo-atomic-wrap" 
         data-base-id="zoneId" data-line-index="1" ...>
   <span class="visible-word">Second line text</span>
   ```

### Inspect Generated SMIL

Check `EPUB/page1.smil`:
```xml
<!-- All fragments should have the SAME timing (simultaneous trigger) -->
<par id="par_zoneId_frag0">
  <text src="page1.xhtml#zoneId_frag0"/>
  <audio src="audio/page1.mp3" clipBegin="2.500s" clipEnd="4.200s"/>
</par>
<par id="par_zoneId_frag1">
  <text src="page1.xhtml#zoneId_frag1"/>
  <audio src="audio/page1.mp3" clipBegin="2.500s" clipEnd="4.200s"/>
</par>
```

Notice: Both fragments have the **same** `clipBegin` and `clipEnd` times!

## Expected Behavior

### ✅ Correct Behavior

- Multi-line paragraphs split into line fragments
- Each fragment has shrink-wrapped width (only covers text)
- All fragments highlight simultaneously when sentence is read
- Highlight appears as tight yellow boxes, not large rectangles
- First line starts at original X, wrapped lines start at left margin

### ❌ Issues to Watch For

- **Large rectangular highlights**: Fragments not created, using full zone width
- **Sequential highlighting**: Fragments have different timings (should be simultaneous)
- **Empty space highlighted**: Width calculation incorrect
- **No highlighting**: SMIL not targeting fragment IDs correctly

## Test Cases

### Test Case 1: Short Single-Line Sentence
- **Input**: Zone with "Hello world."
- **Expected**: No fragmentation (single word-level zone)
- **Why**: Text doesn't wrap, so no line fragments needed

### Test Case 2: Multi-Line Paragraph
- **Input**: Zone with "This is a long sentence that wraps across multiple lines in the PDF layout."
- **Expected**: 2-3 line fragments, each shrink-wrapped
- **Why**: Text exceeds zone width, needs fragmentation

### Test Case 3: Very Long Paragraph
- **Input**: Zone with 5+ lines of text
- **Expected**: Multiple fragments (one per line), all trigger simultaneously
- **Why**: Tests the fragmentation algorithm with many lines

## Troubleshooting

### Fragments Not Created

**Symptom**: Still seeing one large zone after splitting

**Possible causes**:
1. Zone doesn't meet fragmentation criteria (estimatedLines <= 1)
2. Zone has too few words (< 3 words)
3. Zone height suggests single line

**Solution**: Use a zone with more text that clearly wraps

### Fragments Have Different Timings

**Symptom**: Lines highlight one after another, not simultaneously

**Possible causes**:
1. SMIL generation logic not grouping fragments correctly
2. Timing calculation using individual word timings instead of sentence timing

**Solution**: Check `assembleFxlEpub` logic - fragments should share timing

### Highlight Boxes Too Wide

**Symptom**: Yellow highlight covers empty space

**Possible causes**:
1. Width calculation using full zone width instead of shrink-wrapped
2. X offset calculation incorrect

**Solution**: Verify shrink-wrap calculation in `splitZonesBySyncLevel`

## Quick Test Script

You can also test programmatically by calling the API directly:

```bash
# Split zones by word level
curl -X POST http://localhost:8081/api/kitaboo/split-zones-by-level/100/1 \
  -H "Content-Type: application/json" \
  -d '{
    "syncLevel": "word",
    "useAI": false,
    "zones": [
      {
        "id": "p1_z1",
        "type": "text",
        "content": "This is a long sentence that wraps across multiple lines.",
        "x": 100,
        "y": 200,
        "w": 400,
        "h": 80,
        "readingOrder": 1
      }
    ],
    "selectedIds": ["p1_z1"]
  }'
```

Check the response - it should contain multiple zones with `isLineFragment: true`.
