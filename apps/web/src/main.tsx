import React from 'react';
import { createRoot } from 'react-dom/client';
import './studio.css';
import './v5.css';
import App from './App';

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 挂载节点，无法启动 vmaker');

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
