# Sentence-Level Highlighting with Multi-Line Fragmentation

This document explains how sentence-level highlighting works in the Kitaboo FXL system, including the multi-line fragmentation feature.

## Overview

When `syncLevel = 'sentence'`, the system groups words into sentences and highlights entire sentences as they're read. For sentences that wrap across multiple lines, the system uses **multi-line fragmentation** to create tight, shrink-wrapped highlights that only cover the text (not empty space).

## How It Works

### 1. Sentence Splitting

When you select "sentence" as the sync level and click "Draw at selected level":

1. **Zone Content Analysis**: The system splits the zone content by sentence boundaries using regex: `(?<=[.!?])\s+`
   - Example: "Hello world. How are you?" → ["Hello world.", "How are you?"]

2. **Sentence IDs**: Each sentence gets a unique ID:
   - First sentence: `${zone.id}_s0`
   - Second sentence: `${zone.id}_s1`
   - etc.

### 2. Multi-Line Fragmentation (The "Kitaboo Secret")

For each sentence, the system checks if it wraps across multiple lines:

#### Detection Logic

```javascript
// Estimate if sentence wraps
const estimatedSentenceWidth = sentenceChars * avgCharWidth;
const estimatedLines = Math.ceil(estimatedSentenceWidth / zoneWidth);

if (estimatedLines > 1 && sentenceWords.length > 3) {
  // Create line fragments
}
```

#### Line Fragment Creation

If a sentence wraps, it's split into line fragments:

- **Line Fragment 1**: First line of the sentence
  - ID: `${zone.id}_s0_frag0`
  - `baseZoneId`: `${zone.id}_s0` (the sentence ID)
  - Position: Starts at original zone X, shrink-wrapped width
  
- **Line Fragment 2**: Second line (wrapped)
  - ID: `${zone.id}_s0_frag1`
  - `baseZoneId`: `${zone.id}_s0` (same sentence ID)
  - Position: Starts at left margin, shrink-wrapped width

- **Line Fragment 3+**: Additional wrapped lines
  - Same pattern as Line Fragment 2

#### Shrink-Wrap Calculation

Each line fragment gets a precise width based on its character content:

```javascript
const fragmentWidth = (lineCharCount / sentenceChars) * zoneWidth;
```

This ensures the highlight box only covers the actual text, not empty space.

### 3. SMIL Timing (Simultaneous Triggering)

The "secret" to sentence-level highlighting is that **all line fragments of a sentence share the same audio timing**:

#### Timing Calculation

1. **TTS Input**: The full sentence text is sent to TTS
2. **Word Timings**: TTS returns timings for each word
3. **Sentence Timing**: System calculates:
   - `startTime`: First word's `startTimeSec`
   - `endTime`: Last word's `endTimeSec`

#### SMIL Generation

For a sentence with 3 line fragments, the SMIL looks like:

```xml
<!-- All fragments have the SAME timing - they trigger simultaneously -->
<par id="par_zoneId_s0_frag0">
  <text src="page1.xhtml#zoneId_s0_frag0"/>
  <audio src="audio/page1.mp3" clipBegin="2.500s" clipEnd="4.200s"/>
</par>
<par id="par_zoneId_s0_frag1">
  <text src="page1.xhtml#zoneId_s0_frag1"/>
  <audio src="audio/page1.mp3" clipBegin="2.500s" clipEnd="4.200s"/>
</par>
<par id="par_zoneId_s0_frag2">
  <text src="page1.xhtml#zoneId_s0_frag2"/>
  <audio src="audio/page1.mp3" clipBegin="2.500s" clipEnd="4.200s"/>
</par>
```

**Key Point**: All three fragments have identical `clipBegin` and `clipEnd` times. When the audio reaches 2.500s, all three line fragments highlight simultaneously and stay highlighted until 4.200s.

### 4. Visual Highlighting (CSS)

The visual effect is achieved through CSS:

```css
/* When SMIL triggers, Thorium adds -epub-media-overlay-active class */
.smil-target.-epub-media-overlay-active + .visible-word {
    background-color: #FFF59D !important; /* Yellow highlight */
    mix-blend-mode: multiply !important; /* "Stain" effect on background image */
    color: transparent !important; /* Text is transparent - user sees image text */
}
```

**Result**: 
- Yellow highlight appears over all line fragments simultaneously
- Highlight only covers text (shrink-wrapped), not empty space
- Creates a "marker" effect that stains the background image

## Code Flow

### 1. Zone Splitting (`splitZonesBySyncLevel`)

**File**: `backend/src/services/KitabooFxlService.js`

```javascript
// Sentence-level splitting
if (syncLevel === 'sentence') {
  const sentences = content.split(/(?<=[.!?])\s+/);
  
  for (let sentIdx = 0; sentIdx < sentences.length; sentIdx++) {
    const sentence = sentences[sentIdx];
    
    // Check if sentence wraps
    if (estimatedLines > 1) {
      // Create line fragments
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        chunks.push({
          id: `${zone.id}_s${sentIdx}_frag${lineIdx}`,
          baseZoneId: `${zone.id}_s${sentIdx}`,
          isLineFragment: true,
          // ... positioning
        });
      }
    } else {
      // Single-line sentence
      chunks.push({
        id: `${zone.id}_s${sentIdx}`,
        // ... positioning
      });
    }
  }
}
```

### 2. SMIL Fragment Generation (`assembleFxlEpub`)

**File**: `backend/src/services/KitabooFxlService.js`

```javascript
// Group line fragments by baseZoneId
const lineFragmentGroups = {};
textZones.forEach(zone => {
  if (zone.isLineFragment && zone.baseZoneId) {
    if (!lineFragmentGroups[zone.baseZoneId]) {
      lineFragmentGroups[zone.baseZoneId] = [];
    }
    lineFragmentGroups[zone.baseZoneId].push(zone);
  }
});

// For each fragment group, calculate sentence timing
fragments.forEach(frag => {
  smilFragments.push({
    id: frag.id,
    startTime: firstWordTiming.startTimeSec,  // Same for all fragments
    endTime: lastWordTiming.endTimeSec         // Same for all fragments
  });
});
```

### 3. XHTML Generation (`generateFxlPage`)

**File**: `backend/src/utils/epubGenerator.js`

```javascript
// Handle line fragments (works for both word and sentence level)
if (zone.isLineFragment && zone.baseZoneId) {
  return `
    <span id="${zone.id}" class="smil-target kitaboo-atomic-wrap" 
          data-base-id="${zone.baseZoneId}" ...>
    <span class="visible-word">${zone.content}</span>
  `;
}
```

## Example: Multi-Line Sentence

### Input Zone

```
Zone: {
  id: "p1_z1",
  content: "This is a long sentence that wraps across multiple lines in the PDF layout.",
  x: 100,
  y: 200,
  w: 400,
  h: 80
}
```

### After Sentence-Level Splitting

If the sentence wraps across 3 lines:

```
Fragment 1: {
  id: "p1_z1_s0_frag0",
  baseZoneId: "p1_z1_s0",
  content: "This is a long sentence that wraps",
  x: 100,  // Starts at original X
  y: 200,
  w: 380,  // Shrink-wrapped
  h: 25,
  isLineFragment: true
}

Fragment 2: {
  id: "p1_z1_s0_frag1",
  baseZoneId: "p1_z1_s0",
  content: "across multiple lines in the PDF",
  x: 100,  // Wrapped line starts at left margin
  y: 225,
  w: 360,  // Shrink-wrapped
  h: 25,
  isLineFragment: true
}

Fragment 3: {
  id: "p1_z1_s0_frag2",
  baseZoneId: "p1_z1_s0",
  content: "layout.",
  x: 100,
  y: 250,
  w: 60,   // Shrink-wrapped (just covers "layout.")
  h: 25,
  isLineFragment: true
}
```

### SMIL Output

```xml
<par id="par_p1_z1_s0_frag0">
  <text src="page1.xhtml#p1_z1_s0_frag0"/>
  <audio src="audio/page1.mp3" clipBegin="1.200s" clipEnd="3.500s"/>
</par>
<par id="par_p1_z1_s0_frag1">
  <text src="page1.xhtml#p1_z1_s0_frag1"/>
  <audio src="audio/page1.mp3" clipBegin="1.200s" clipEnd="3.500s"/>
</par>
<par id="par_p1_z1_s0_frag2">
  <text src="page1.xhtml#p1_z1_s0_frag2"/>
  <audio src="audio/page1.mp3" clipBegin="1.200s" clipEnd="3.500s"/>
</par>
```

**Result**: When audio reaches 1.200s, all three line fragments highlight simultaneously and stay highlighted until 3.500s.

## Testing

See `TESTING_MULTILINE_FRAGMENTATION.md` for detailed testing instructions.

### Quick Test

1. Open Kitaboo Zoning Studio
2. Select a zone with a multi-line paragraph
3. Set sync level to **"sentence"**
4. Click "Draw at selected level"
5. Verify: Multiple line fragments created (one per line)
6. Publish EPUB and test in Thorium Reader
7. Verify: All line fragments highlight simultaneously when sentence is read

## Key Differences: Word vs Sentence Level

| Aspect | Word Level | Sentence Level |
|--------|-----------|----------------|
| **Grouping** | One highlight per word | One highlight per sentence |
| **Timing** | Each word has its own timing | All words in sentence share timing |
| **Line Fragments** | Fragments grouped by original zone | Fragments grouped by sentence ID |
| **SMIL** | Many `<par>` elements (one per word) | Fewer `<par>` elements (one per sentence) |
| **Highlight Duration** | Short (word duration) | Longer (sentence duration) |

## Benefits

1. **Professional Look**: Tight, shrink-wrapped highlights that only cover text
2. **Natural Reading**: Entire sentences highlight as they're spoken
3. **No Empty Space**: Highlights don't cover gaps between lines
4. **Simultaneous Triggering**: All line fragments of a sentence highlight together
5. **Kitaboo-Compatible**: Matches the behavior of professional Kitaboo FXL files
