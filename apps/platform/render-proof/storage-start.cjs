const {spawn}=require('node:child_process')
const url=new URL(process.env.DATABASE_URL)
process.env.DB_SUPER_USER=decodeURIComponent(url.username)
process.env.AUTH_JWT_SECRET=process.env.JWT_SECRET
const child=spawn(process.execPath,['dist/start/server.js'],{env:process.env,stdio:'inherit'})
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal))
child.on('exit',code=>process.exit(code??1))
