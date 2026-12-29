import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: {
      rolldownOptions: {
        // Two entries: the app entry, and the DB worker that runs one thread per
        // connection so query parsing never touches the UI thread.
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          dbworker: resolve(__dirname, 'src/main/db/worker.ts')
        },
        output: {
          entryFileNames: '[name].js',
          format: 'cjs'
        }
      }
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  preload: {
    build: {
      rolldownOptions: {
        input: resolve(__dirname, 'src/preload/index.ts'),
        output: { entryFileNames: '[name].js', format: 'cjs' }
      }
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@': resolve(__dirname, 'src/renderer/src')
      }
    },
    build: {
      rolldownOptions: {
        input: resolve(__dirname, 'src/renderer/index.html')
      }
    }
  }
})
