import {defineConfig} from 'vite';
import vue from '@vitejs/plugin-vue';
export default defineConfig({plugins:[vue()],define:{'process.env.NODE_ENV':JSON.stringify('production')},build:{outDir:'dist-embedded',emptyOutDir:true,
 lib:{entry:'src/embedded.js',formats:['es'],fileName:()=> 'ai-workspace.js',cssFileName:'ai-workspace'},
 rollupOptions:{output:{assetFileNames:'ai-workspace.[ext]',inlineDynamicImports:true}}}});
