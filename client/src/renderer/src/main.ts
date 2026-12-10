import { createApp } from 'vue'
import './styles/editorial.css'
import App from './App.vue'

// 首帧主题：主进程在窗口 URL 上同步传入，早于 Vue 挂载即生效。
// 不能用 index.html 内联脚本——CSP 的 script-src 只允许 'self'。
const initialTheme = new URLSearchParams(window.location.search).get('theme')
document.documentElement.setAttribute('data-theme', initialTheme === 'dark' ? 'dark' : 'light')

createApp(App).mount('#app')
