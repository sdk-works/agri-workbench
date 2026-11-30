import {createApp} from 'vue';
import App from './WorkspaceApp.vue';
import './style.css';
import './embedded.css';
export function mountWorkspace(element,options={}) {
 window.__JY_UNIFIED__=true;
 const app=createApp(App,{...options,embedded:true});
 const vm=app.mount(element);
 return {navigate:page=>vm.navigate(page),unmount:()=>app.unmount()};
}
