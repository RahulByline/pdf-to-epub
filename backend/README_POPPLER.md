# Poppler-Utils Installation Guide

This application uses **poppler-utils** (specifically the `pdfimages` command) for extracting images from PDF files. It's the most reliable method for image extraction.

## Why Poppler-Utils?

- ✅ **Most Reliable**: Produces valid, properly formatted images
- ✅ **Fast**: Direct extraction from PDF without rendering
- ✅ **High Quality**: Preserves original image quality
- ✅ **Validated**: All extracted images are automatically validated

## Installation

### Windows

1. **Download Poppler for Windows:**
   - Visit: http://blog.alivate.com.au/poppler-windows/
   - Or: https://github.com/oschwartz10612/poppler-windows/releases/
   - Download the latest release (zip file)

2. **Extract the Archive:**
   - Extract to a location like `C:\poppler\` or `C:\Program Files\poppler\`

3. **Add to PATH (Recommended):**
   - Open System Properties → Environment Variables
   - Add `C:\poppler\bin` (or your installation path) to the PATH variable
   - Restart your terminal/command prompt

4. **Or Install to Specific Location:**
   - The application will check these locations automatically:
     - `C:\Program Files\poppler\bin\pdfimages.exe`
     - `C:\Program Files (x86)\poppler\bin\pdfimages.exe`
     - `C:\poppler\bin\pdfimages.exe`

5. **Verify Installation:**
   ```cmd
   pdfimages.exe -v
   ```

### macOS

```bash
brew install poppler
```

Verify:
```bash
pdfimages -v
```

### Linux (Ubuntu/Debian)

```bash
sudo apt-get update
sudo apt-get install poppler-utils
```

Verify:
```bash
pdfimages -v
```

### Linux (CentOS/RHEL)

```bash
sudo yum install poppler-utils
```

### Linux (Fedora)

```bash
sudo dnf install poppler-utils
```

## Check Installation

Run the check script:

```bash
node scripts/check-poppler.js
```

This will verify if poppler-utils is installed and accessible.

## How It Works

1. **Priority Order:**
   - First tries: poppler-utils (pdfimages) - **Most Reliable**
   - Falls back to: PDF.js + Canvas - If poppler-utils not available
   - Falls back to: pdf-lib - Last resort

2. **Image Validation:**
   - All extracted images are validated using Sharp
   - Invalid images are automatically deleted
   - Only valid images are returned

3. **Automatic Detection:**
   - The application automatically detects if poppler-utils is available
   - No configuration needed if installed in PATH
   - Works with custom installation paths on Windows

## Troubleshooting

### Windows: "pdfimages.exe is not recognized"

**Solution 1:** Add to PATH
- Add the poppler `bin` folder to your system PATH
- Restart terminal/IDE

**Solution 2:** Install to Standard Location
- Install to `C:\poppler\bin\` or `C:\Program Files\poppler\bin\`
- The application will auto-detect these locations

**Solution 3:** Manual Path
- If installed elsewhere, ensure the path is in your system PATH variable

### Linux/macOS: "command not found"

**Solution:** Install poppler-utils using your package manager (see installation instructions above)

### Images Still Not Working

1. **Check Installation:**
   ```bash
   node scripts/check-poppler.js
   ```

2. **Check Logs:**
   - Look for `[PDF Image Extraction]` messages in console
   - Should see: "poppler-utils (pdfimages) is available"

3. **Verify Images:**
   - Use the Diagnostics button in the EPUB Image Editor
   - Check if images are valid

## Benefits

- ✅ **Better Image Quality**: Direct extraction preserves original quality
- ✅ **Faster Processing**: No rendering overhead
- ✅ **More Reliable**: Produces valid images that work in browsers
- ✅ **Automatic Fallback**: Works even if poppler-utils is not installed

## Notes

- Poppler-utils is **optional** but **highly recommended**
- The application will work without it, but image extraction may be less reliable
- All extracted images are validated regardless of extraction method
