import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'animal-island-ui/style';
import './styles.css';
import './themes.css';
import App from './App';
import { installPluginSdk } from './plugins/plugin-sdk';
import { builtInThemes, registerTheme } from './themes';

builtInThemes.forEach(registerTheme);
installPluginSdk();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
