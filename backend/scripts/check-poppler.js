#!/usr/bin/env node
/**
 * Check if poppler-utils (pdfimages) is installed and accessible
 * Provides installation instructions if not found
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';

const execAsync = promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function checkPopplerUtils() {
  console.log('🔍 Checking for poppler-utils (pdfimages)...\n');
  
  const isWindows = process.platform === 'win32';
  let pdfImagesExe = 'pdfimages';
  
  if (isWindows) {
    // Common Windows installation paths
    const possiblePaths = [
      'pdfimages.exe', // In PATH
      'C:\\Program Files\\poppler\\bin\\pdfimages.exe',
      'C:\\Program Files (x86)\\poppler\\bin\\pdfimages.exe',
      'C:\\poppler\\bin\\pdfimages.exe',
      path.join(process.cwd(), 'poppler', 'bin', 'pdfimages.exe'),
      path.join(process.cwd(), 'tools', 'poppler', 'bin', 'pdfimages.exe')
    ];
    
    let foundPath = null;
    for (const possiblePath of possiblePaths) {
      try {
        const checkCmd = possiblePath.includes(' ') ? `"${possiblePath}" -v` : `${possiblePath} -v`;
        await execAsync(checkCmd, { timeout: 3000 });
        foundPath = possiblePath;
        break;
      } catch (e) {
        continue;
      }
    }
    
    if (foundPath) {
      pdfImagesExe = foundPath;
    } else {
      pdfImagesExe = 'pdfimages.exe';
    }
  }
  
  try {
    const checkCmd = isWindows && pdfImagesExe.includes(' ') 
      ? `"${pdfImagesExe}" -v` 
      : `${pdfImagesExe} -v`;
    
    const { stdout, stderr } = await execAsync(checkCmd, { timeout: 5000 });
    console.log('✅ poppler-utils (pdfimages) is installed and accessible!');
    console.log(`   Location: ${pdfImagesExe}`);
    if (stdout) console.log(`   Version info: ${stdout.trim()}`);
    return true;
  } catch (error) {
    console.log('❌ poppler-utils (pdfimages) is NOT installed or not in PATH\n');
    console.log('📦 Installation Instructions:\n');
    
    if (isWindows) {
      console.log('Windows:');
      console.log('1. Download Poppler for Windows from:');
      console.log('   http://blog.alivate.com.au/poppler-windows/');
      console.log('   or');
      console.log('   https://github.com/oschwartz10612/poppler-windows/releases/');
      console.log('');
      console.log('2. Extract the zip file');
      console.log('3. Add the "bin" folder to your system PATH, or');
      console.log('   Copy pdfimages.exe to one of these locations:');
      console.log('   - C:\\Program Files\\poppler\\bin\\');
      console.log('   - C:\\poppler\\bin\\');
      console.log('   - Or add to PATH environment variable');
      console.log('');
      console.log('4. Restart your terminal/command prompt');
      console.log('5. Verify installation by running: pdfimages.exe -v');
    } else if (process.platform === 'darwin') {
      console.log('macOS:');
      console.log('   brew install poppler');
    } else {
      console.log('Linux (Ubuntu/Debian):');
      console.log('   sudo apt-get update');
      console.log('   sudo apt-get install poppler-utils');
      console.log('');
      console.log('Linux (CentOS/RHEL):');
      console.log('   sudo yum install poppler-utils');
      console.log('');
      console.log('Linux (Fedora):');
      console.log('   sudo dnf install poppler-utils');
    }
    
    console.log('\n💡 Note: poppler-utils is optional but recommended for better image extraction.');
    console.log('   The application will fall back to PDF.js if poppler-utils is not available.\n');
    
    return false;
  }
}

// Run check
checkPopplerUtils()
  .then(installed => {
    process.exit(installed ? 0 : 1);
  })
  .catch(error => {
    console.error('Error checking poppler-utils:', error.message);
    process.exit(1);
  });
