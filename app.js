"use strict";


class CompileError extends Error {
  constructor(message, token) {
    super(token ? `${message} at ${token.line}:${token.col}` : message);
    this.name = 'CompileError';
    this.token = token || null;
  }
}

const KEYWORDS = new Set([
  'and','break','continue','do','else','elseif','end','false','for','function','if','in','local','nil','not','or','repeat','return','then','true','until','while'
]);

class Lexer {
  constructor(source) {
    this.s = source;
    this.i = 0;
    this.line = 1;
    this.col = 1;
    this.tokens = [];
  }

  peek(n=0) { return this.s[this.i+n] || ''; }
  eof() { return this.i >= this.s.length; }
  advance() {
    const c = this.s[this.i++] || '';
    if (c === '\n') { this.line++; this.col = 1; } else this.col++;
    return c;
  }
  loc() { return {line:this.line,col:this.col,index:this.i}; }
  add(type, value, start, raw=null) {
    this.tokens.push({type,value,line:start.line,col:start.col,index:start.index,raw:raw==null?value:raw});
  }

  matchLongBracketAt(pos) {
    if (this.s[pos] !== '[') return null;
    let j = pos+1;
    while (this.s[j] === '=') j++;
    if (this.s[j] !== '[') return null;
    return {eq:j-pos-1, openLen:j-pos+1};
  }

  readLongBracket(start, info) {
    for (let k=0;k<info.openLen;k++) this.advance();
    const close = ']' + '='.repeat(info.eq) + ']';
    const contentStart = this.i;
    const end = this.s.indexOf(close, this.i);
    if (end < 0) throw new CompileError('unterminated long string/comment', {line:start.line,col:start.col});
    let value = this.s.slice(contentStart, end);
    // Lua removes an immediate first newline from long strings/comments.
    if (value.startsWith('\r\n')) value = value.slice(2);
    else if (value.startsWith('\n') || value.startsWith('\r')) value = value.slice(1);
    while (this.i < end + close.length) this.advance();
    return value;
  }

  skipWhitespaceAndComments() {
    while (!this.eof()) {
      let moved = false;
      while (/\s/.test(this.peek())) { this.advance(); moved = true; }
      if (this.peek()==='-' && this.peek(1)==='-') {
        moved = true;
        this.advance(); this.advance();
        const info = this.matchLongBracketAt(this.i);
        if (info) {
          const st=this.loc();
          this.readLongBracket(st, info);
        } else {
          while (!this.eof() && this.peek() !== '\n') this.advance();
        }
      }
      if (!moved) break;
    }
  }

  readIdentifier(start) {
    let v='';
    while (/[A-Za-z0-9_]/.test(this.peek())) v += this.advance();
    this.add(KEYWORDS.has(v)?'kw':'id',v,start,v);
  }

  readNumber(start) {
    const st = this.i;
    // Hex / binary literals first.
    if (this.peek()==='0' && (this.peek(1)==='x' || this.peek(1)==='X')) {
      this.advance(); this.advance();
      while (/[0-9A-Fa-f_]/.test(this.peek())) this.advance();
      if (this.peek()==='.') { this.advance(); while (/[0-9A-Fa-f_]/.test(this.peek())) this.advance(); }
      if (this.peek()==='p' || this.peek()==='P') {
        this.advance(); if (this.peek()==='+'||this.peek()==='-') this.advance();
        while (/[0-9_]/.test(this.peek())) this.advance();
      }
    } else if (this.peek()==='0' && (this.peek(1)==='b' || this.peek(1)==='B')) {
      this.advance(); this.advance();
      while (/[01_]/.test(this.peek())) this.advance();
    } else {
      if (this.peek()==='.') this.advance();
      while (/[0-9_]/.test(this.peek())) this.advance();
      if (this.peek()==='.' && this.peek(1)!=='.') {
        this.advance(); while (/[0-9_]/.test(this.peek())) this.advance();
      }
      if (this.peek()==='e' || this.peek()==='E') {
        this.advance(); if (this.peek()==='+'||this.peek()==='-') this.advance();
        while (/[0-9_]/.test(this.peek())) this.advance();
      }
    }
    const raw=this.s.slice(st,this.i);
    this.add('number',raw,start,raw);
  }

  decodeEscape() {
    const c=this.advance();
    const map={a:'\x07',b:'\b',f:'\f',n:'\n',r:'\r',t:'\t',v:'\x0b','\\':'\\','"':'"',"'":"'"};
    if (Object.prototype.hasOwnProperty.call(map,c)) return map[c];
    if (c==='\n') return '\n';
    if (c==='\r') { if (this.peek()==='\n') this.advance(); return '\n'; }
    if (c==='z') { while (/\s/.test(this.peek())) this.advance(); return ''; }
    if (c==='x') {
      let h=''; for(let k=0;k<2;k++){ if(!/[0-9A-Fa-f]/.test(this.peek())) throw new CompileError('invalid hex escape',{line:this.line,col:this.col}); h+=this.advance(); }
      return String.fromCharCode(parseInt(h,16));
    }
    if (c==='u' && this.peek()==='{') {
      this.advance(); let h=''; while(!this.eof() && this.peek()!=='}'){ h+=this.advance(); }
      if(this.peek()!=='}') throw new CompileError('unterminated unicode escape',{line:this.line,col:this.col});
      this.advance();
      const cp=parseInt(h,16); if(!Number.isFinite(cp)) throw new CompileError('invalid unicode escape',{line:this.line,col:this.col});
      return String.fromCodePoint(cp);
    }
    if (/[0-9]/.test(c)) {
      let d=c; for(let k=0;k<2 && /[0-9]/.test(this.peek());k++) d+=this.advance();
      return String.fromCharCode(parseInt(d,10)%256);
    }
    // Luau treats unknown escaped punctuation as itself in several cases; preserve char.
    return c;
  }

  readQuoted(start) {
    const quote=this.advance();
    let value='';
    while(!this.eof()) {
      const c=this.advance();
      if(c===quote) {
        const raw=this.s.slice(start.index,this.i);
        this.add('string',value,start,raw); return;
      }
      if(c==='\\') value += this.decodeEscape();
      else {
        if(c==='\n' || c==='\r') throw new CompileError('unterminated string literal',{line:start.line,col:start.col});
        value += c;
      }
    }
    throw new CompileError('unterminated string literal',{line:start.line,col:start.col});
  }

  tokenize() {
    const multi=['...','..=','//=','<<=','>>=','==','~=','<=','>=','+=','-=','*=','/=','%=','^=','//','..','::','->','<<','>>'];
    while(!this.eof()) {
      this.skipWhitespaceAndComments();
      if(this.eof()) break;
      const start=this.loc();
      const c=this.peek();
      if(/[A-Za-z_]/.test(c)) { this.readIdentifier(start); continue; }
      if(/[0-9]/.test(c) || (c==='.' && /[0-9]/.test(this.peek(1)))) { this.readNumber(start); continue; }
      if(c==='"' || c==="'") { this.readQuoted(start); continue; }
      const info=this.matchLongBracketAt(this.i);
      if(info) {
        const val=this.readLongBracket(start,info);
        const raw=this.s.slice(start.index,this.i);
        this.add('string',val,start,raw); continue;
      }
      let found=null;
      for(const m of multi){ if(this.s.startsWith(m,this.i)){ found=m; break; } }
      if(found){ for(let k=0;k<found.length;k++) this.advance(); this.add('sym',found,start,found); continue; }
      const singles='+-*/%^#=<>();:,{}[].';
      if(singles.includes(c)) { this.advance(); this.add('sym',c,start,c); continue; }
      throw new CompileError(`unexpected character ${JSON.stringify(c)}`,{line:start.line,col:start.col});
    }
    this.tokens.push({type:'eof',value:'<eof>',line:this.line,col:this.col,index:this.i,raw:''});
    return this.tokens;
  }
}

const BIN_PREC = {
  'or':[1,'L'], 'and':[2,'L'],
  '==':[3,'L'], '~=':[3,'L'], '<':[3,'L'], '>':[3,'L'], '<=':[3,'L'], '>=':[3,'L'],
  '..':[4,'R'],
  '+':[5,'L'], '-':[5,'L'],
  '*':[6,'L'], '/':[6,'L'], '//':[6,'L'], '%':[6,'L'],
  '^':[8,'R']
};

class Parser {
  constructor(tokens) { this.t=tokens; this.i=0; }
  cur(n=0){return this.t[this.i+n]||this.t[this.t.length-1];}
  is(v,n=0){const t=this.cur(n);return (t.type==='sym'||t.type==='kw'||t.type==='eof')&&t.value===v;}
  type(tp,n=0){return this.cur(n).type===tp;}
  next(){return this.t[this.i++];}
  expect(v){const t=this.cur();if(!this.is(v))throw new CompileError(`expected ${v}, got ${t.value}`,t);this.i++;return t;}
  expectId(){const t=this.cur();if(t.type!=='id')throw new CompileError(`expected identifier, got ${t.value}`,t);this.i++;return t;}
  consume(v){if(this.is(v)){return this.next();}return null;}

  parseChunk(){
    const body=this.parseBlock(new Set(['<eof>']));
    if(this.cur().type!=='eof') throw new CompileError('expected end of file',this.cur());
    return {type:'Chunk',body};
  }

  parseBlock(terminators){
    const body=[];
    while(this.cur().type!=='eof' && !((this.cur().type==='sym'||this.cur().type==='kw'||this.cur().type==='eof')&&terminators.has(this.cur().value))) {
      if(this.consume(';')) continue;
      body.push(this.parseStatement());
      this.consume(';');
    }
    return body;
  }

  parseStatement(){
    const t=this.cur();
    switch(t.type==='kw'?t.value:''){
      case 'local': return this.parseLocal();
      case 'function': return this.parseFunctionStatement(false);
      case 'if': return this.parseIfStatement();
      case 'while': return this.parseWhile();
      case 'repeat': return this.parseRepeat();
      case 'for': return this.parseFor();
      case 'do': return this.parseDo();
      case 'return': return this.parseReturn();
      case 'break': this.next(); return {type:'Break',line:t.line};
      case 'continue': this.next(); return {type:'Continue',line:t.line};
      default: return this.parseAssignmentOrCall();
    }
  }

  // Type declarations do not affect runtime. We conservatively consume one declaration
  // by balancing delimiters until a statement boundary that is safe in Luau source.
  parseTypeDeclarationAsNoop(){
    const start=this.next();
    if(start.value==='export') { if(!this.is('type')) throw new CompileError('unsupported export statement',start); this.next(); }
    if(this.is('function')) {
      // type function ... end: runtime-erased. Consume balanced function/end.
      this.next();
      let depth=1;
      while(this.cur().type!=='eof' && depth>0){
        const v=this.next().value;
        if(v==='function' || v==='if' || v==='do' || v==='for' || v==='while' || v==='repeat') depth++;
        else if(v==='end' || v==='until') depth--;
      }
      return {type:'Noop'};
    }
    if(this.type('id')) this.next();
    // generic params
    if(this.consume('<')) this.skipBalanced('<','>');
    if(this.consume('=')) {
      let par=0,bra=0,cur=0,ang=0;
      while(this.cur().type!=='eof') {
        const v=this.cur().value;
        if(v==='(')par++; else if(v===')'){if(par===0)break;par--;}
        else if(v==='[')bra++; else if(v===']')bra--;
        else if(v==='{')cur++; else if(v==='}')cur--;
        else if(v==='<')ang++; else if(v==='>'&&ang>0)ang--;
        if(par===0&&bra===0&&cur===0&&ang===0 && (v===';' || v==='local' || v==='function' || v==='if' || v==='for' || v==='while' || v==='repeat' || v==='do' || v==='return')) break;
        this.next();
      }
    }
    return {type:'Noop'};
  }
  skipBalanced(open,close){
    let d=1;
    while(this.cur().type!=='eof'&&d>0){const v=this.next().value;if(v===open)d++;else if(v===close)d--;}
  }

  skipTypeUntil(delims){
    let p=0,b=0,c=0,a=0;
    while(this.cur().type!=='eof'){
      const v=this.cur().value;
      if(p===0&&b===0&&c===0&&a===0&&delims.has(v)) return;
      if(v==='(')p++; else if(v===')'){if(p===0&&delims.has(')'))return;p=Math.max(0,p-1);}
      else if(v==='[')b++; else if(v===']')b=Math.max(0,b-1);
      else if(v==='{')c++; else if(v==='}')c=Math.max(0,c-1);
      else if(v==='<')a++; else if(v==='>')a=Math.max(0,a-1);
      this.next();
    }
  }

  parseLocal(){
    const st=this.expect('local');
    if(this.consume('function')) {
      const name=this.expectId().value;
      const fn=this.parseFunctionBody(false, st.line);
      return {type:'LocalFunction',name,fn,line:st.line};
    }
    const names=[];
    do {
      const id=this.expectId(); names.push(id.value);
      if(this.consume(':')) this.skipTypeUntil(new Set([',','=']));
    } while(this.consume(','));
    const values=this.consume('=')?this.parseExprList():[];
    return {type:'Local',names,values,line:st.line};
  }

  parseFunctionName(){
    let expr={type:'Name',name:this.expectId().value};
    while(this.consume('.')) expr={type:'Index',object:expr,key:{type:'String',value:this.expectId().value},dot:true};
    let method=null;
    if(this.consume(':')) {
      method=this.expectId().value;
      expr={type:'Index',object:expr,key:{type:'String',value:method},dot:true};
    }
    return {expr,method};
  }
  parseFunctionStatement(){
    const st=this.expect('function');
    const {expr,method}=this.parseFunctionName();
    const fn=this.parseFunctionBody(!!method,st.line);
    return {type:'Assign',targets:[expr],values:[fn],op:'=',line:st.line};
  }

  parseFunctionBody(addSelf,line){
    this.expect('(');
    const params=[]; let vararg=false;
    if(!this.is(')')) {
      while(true){
        if(this.consume('...')) { vararg=true; if(this.consume(':')) this.skipTypeUntil(new Set([')'])); break; }
        const id=this.expectId(); params.push(id.value);
        if(this.consume(':')) this.skipTypeUntil(new Set([',',')']));
        if(!this.consume(',')) break;
      }
    }
    this.expect(')');
    if(this.consume(':')) this.skipTypeUntil(new Set(['local','function','if','for','while','repeat','do','return','end']));
    if(addSelf) params.unshift('self');
    const body=this.parseBlock(new Set(['end']));
    this.expect('end');
    return {type:'Function',params,vararg,body,line};
  }

  parseIfStatement(){
    const st=this.expect('if');
    const clauses=[];
    const cond=this.parseExpression(); this.expect('then');
    clauses.push({cond,body:this.parseBlock(new Set(['elseif','else','end']))});
    while(this.consume('elseif')) { const c=this.parseExpression(); this.expect('then'); clauses.push({cond:c,body:this.parseBlock(new Set(['elseif','else','end']))}); }
    let elseBody=[]; if(this.consume('else')) elseBody=this.parseBlock(new Set(['end']));
    this.expect('end'); return {type:'If',clauses,elseBody,line:st.line};
  }
  parseWhile(){const st=this.expect('while');const cond=this.parseExpression();this.expect('do');const body=this.parseBlock(new Set(['end']));this.expect('end');return{type:'While',cond,body,line:st.line};}
  parseRepeat(){const st=this.expect('repeat');const body=this.parseBlock(new Set(['until']));this.expect('until');const cond=this.parseExpression();return{type:'Repeat',body,cond,line:st.line};}
  parseDo(){const st=this.expect('do');const body=this.parseBlock(new Set(['end']));this.expect('end');return{type:'Do',body,line:st.line};}
  parseFor(){
    const st=this.expect('for');
    const first=this.expectId().value;
    if(this.consume('=')) {
      const init=this.parseExpression();this.expect(',');const limit=this.parseExpression();let step=null;if(this.consume(','))step=this.parseExpression();
      this.expect('do');const body=this.parseBlock(new Set(['end']));this.expect('end');return{type:'ForNum',name:first,init,limit,step,body,line:st.line};
    }
    const names=[first];while(this.consume(',')) names.push(this.expectId().value);
    this.expect('in');const values=this.parseExprList();this.expect('do');const body=this.parseBlock(new Set(['end']));this.expect('end');return{type:'ForIn',names,values,body,line:st.line};
  }
  parseReturn(){
    const st=this.expect('return');
    const stop=new Set(['end','else','elseif','until','<eof>',';']);
    const values=((this.cur().type==='sym'||this.cur().type==='kw'||this.cur().type==='eof')&&stop.has(this.cur().value))?[]:this.parseExprList();
    return{type:'Return',values,line:st.line};
  }

  parseAssignmentOrCall(){
    const first=this.parseSuffixedExpression();
    const targets=[first];
    while(this.consume(',')) targets.push(this.parseSuffixedExpression());
    const op=this.cur().value;
    const assigns=new Set(['=','+=','-=','*=','/=','//=','%=','^=','..=']);
    if(assigns.has(op)) {
      this.next();
      const values=this.parseExprList();
      if(op!=='=' && targets.length!==1) throw new CompileError('compound assignment requires one target',this.cur(-1));
      for(const t of targets) if(!this.isAssignable(t)) throw new CompileError('invalid assignment target',this.cur());
      return{type:'Assign',targets,values,op,line:first.line||0};
    }
    if(targets.length!==1 || (first.type!=='Call'&&first.type!=='MethodCall')) throw new CompileError('expected assignment or function call statement',this.cur());
    return{type:'CallStmt',expr:first,line:first.line||0};
  }
  isAssignable(e){return e.type==='Name'||e.type==='Index';}

  parseExprList(){const a=[this.parseExpression()];while(this.consume(','))a.push(this.parseExpression());return a;}

  parseExpression(minPrec=0){
    let left=this.parseUnary();
    while(true){
      const tok=this.cur(); const op=tok.value; const ent=(tok.type==='sym'||tok.type==='kw')?BIN_PREC[op]:null; if(!ent||ent[0]<minPrec)break;
      this.next(); const [prec,assoc]=ent; const right=this.parseExpression(assoc==='L'?prec+1:prec);
      left={type:'Binary',op,left,right,line:left.line||0};
    }
    return left;
  }
  parseUnary(){
    const t0=this.cur(),v=t0.value;
    if((t0.type==='kw'&&v==='not')||(t0.type==='sym'&&(v==='-'||v==='#'))) {const t=this.next();return{type:'Unary',op:v,expr:this.parseExpression(7),line:t.line};}
    return this.parseSuffixedExpression();
  }

  parseSuffixedExpression(){
    let e=this.parsePrimary();
    while(true){
      if(this.consume('[')){const key=this.parseExpression();this.expect(']');e={type:'Index',object:e,key,line:e.line||0};continue;}
      if(this.consume('.')){const id=this.expectId();e={type:'Index',object:e,key:{type:'String',value:id.value,line:id.line},dot:true,line:e.line||0};continue;}
      if(this.consume(':')){const id=this.expectId();const args=this.parseCallArgs();e={type:'MethodCall',object:e,method:id.value,args,line:e.line||0};continue;}
      if(this.is('(')||this.is('{')||this.type('string')){const args=this.parseCallArgs();e={type:'Call',callee:e,args,line:e.line||0};continue;}
      if(this.consume('::')){ this.skipTypeUntil(new Set([',',')',']','}',';','then','do','end','else','elseif','until','and','or','==','~=','<','>','<=','>=','+','-','*','/','//','%','^','..'])); e={type:'Group',expr:e,line:e.line||0}; continue; }
      break;
    }
    return e;
  }

  parseCallArgs(){
    if(this.consume('(')){const a=this.is(')')?[]:this.parseExprList();this.expect(')');return a;}
    if(this.is('{')) return [this.parseTable()];
    if(this.type('string')) {const t=this.next();return[{type:'String',value:t.value,line:t.line}];}
    throw new CompileError('expected function call arguments',this.cur());
  }

  parsePrimary(){
    const t=this.cur();
    if(t.type==='number'){this.next();return{type:'Number',raw:t.value,line:t.line};}
    if(t.type==='string'){this.next();return{type:'String',value:t.value,line:t.line};}
    if(t.type==='id'){this.next();return{type:'Name',name:t.value,line:t.line};}
    if(t.value==='nil'){this.next();return{type:'Nil',line:t.line};}
    if(t.value==='true'||t.value==='false'){this.next();return{type:'Boolean',value:t.value==='true',line:t.line};}
    if(t.value==='...'){this.next();return{type:'Vararg',line:t.line};}
    if(t.value==='function'){this.next();return this.parseFunctionBody(false,t.line);}
    if(t.value==='{')return this.parseTable();
    if(t.value==='('){this.next();const x=this.parseExpression();this.expect(')');return{type:'Group',expr:x,line:t.line};}
    if(t.value==='if') return this.parseIfExpression();
    throw new CompileError(`unexpected token in expression: ${t.value}`,t);
  }

  parseIfExpression(){
    const st=this.expect('if');const cond=this.parseExpression();this.expect('then');const yes=this.parseExpression();this.expect('else');const no=this.parseExpression();return{type:'IfExpr',cond,yes,no,line:st.line};
  }

  parseTable(){
    const st=this.expect('{'); const fields=[];
    while(!this.is('}')){
      if(this.consume('[')){const key=this.parseExpression();this.expect(']');this.expect('=');const value=this.parseExpression();fields.push({kind:'key',key,value});}
      else if(this.type('id') && this.is('=',1)){const id=this.next();this.next();fields.push({kind:'key',key:{type:'String',value:id.value,line:id.line},value:this.parseExpression()});}
      else fields.push({kind:'array',value:this.parseExpression()});
      if(!this.consume(',')&&!this.consume(';'))break;
    }
    this.expect('}');return{type:'Table',fields,line:st.line};
  }
}

function lexParse(source){const tokens=new Lexer(source).tokenize();return new Parser(tokens).parseChunk();}





const OPS = [
  'K','GETL','DECL','SETL','GETG','SETG','GETI','SETI','POP','DUP',
  'UN','BIN','JMP','JF','JT','ENTER','EXIT','UNWIND','CLOS',
  'EMPTY','PACK','MERGE','PGET','CALL1','CALLM','MCALL1','MCALLM','VAR1','VARM','RET',
  'NEWT','TSET','TSETN','TAPPM','FORTEST','JNIL'
];
const UNOPS={not:1,'-':2,'#':3};
const BINOPS={
  '+':1,'-':2,'*':3,'/':4,'//':5,'%':6,'^':7,'..':8,
  '==':9,'~=':10,'<':11,'>':12,'<=':13,'>=':14
};

class Label { constructor(){this.pos=null;} }
class ProgramCompiler {
  constructor(){
    this.constants=[]; this.constMap=new Map();
    this.functions=[]; this.nextBind=1;
  }
  c(v){
    let key;
    if(v===null) key='n';
    else if(typeof v==='string') key='s:'+v;
    else if(typeof v==='number') key='d:'+(Object.is(v,-0)?'-0':String(v));
    else if(typeof v==='boolean') key='b:'+(v?1:0);
    else throw new Error('bad constant');
    if(this.constMap.has(key)) return this.constMap.get(key);
    const i=this.constants.length;this.constants.push(v);this.constMap.set(key,i);return i;
  }
  bind(){return this.nextBind++;}
  addFunction(ast, outerScopes, isMain=false){
    const id=this.functions.length;
    this.functions.push(null);
    const fc=new FunctionCompiler(this,ast,outerScopes,isMain);
    this.functions[id]=fc.compile();
    return id;
  }
  compile(source){
    const tokens=new Lexer(source).tokenize();
    const ast=new Parser(tokens).parseChunk();
    const mainAst={type:'Function',params:[],vararg:true,body:ast.body,line:1};
    const main=this.addFunction(mainAst,[],true);
    return {constants:this.constants,functions:this.functions,main,bindings:this.nextBind-1};
  }
}

class FunctionCompiler {
  constructor(P,ast,outerScopes,isMain){
    this.P=P;this.ast=ast;this.outerScopes=outerScopes.map(m=>new Map(m));this.isMain=isMain;
    this.code=[];this.scopes=[new Map()];this.depth=0;this.loops=[];
    this.params=[];
    for(const name of ast.params||[]){const id=P.bind();this.scopes[0].set(name,id);this.params.push(id);}
  }
  emit(op,...args){this.code.push({op,args});return this.code.length-1;}
  label(){return new Label();}
  mark(l){l.pos=this.code.length;}
  j(op,l){this.emit(op,l);}
  finalize(){
    return this.code.map(ins=>[ins.op,...ins.args.map(a=>a instanceof Label?a.pos:a)]);
  }
  resolve(name){
    for(let i=this.scopes.length-1;i>=0;i--) if(this.scopes[i].has(name)) return this.scopes[i].get(name);
    for(let i=this.outerScopes.length-1;i>=0;i--) if(this.outerScopes[i].has(name)) return this.outerScopes[i].get(name);
    return null;
  }
  define(name,id=null){id=id||this.P.bind();this.scopes[this.scopes.length-1].set(name,id);return id;}
  hidden(){return this.P.bind();}
  enterScope(){this.emit('ENTER');this.scopes.push(new Map());this.depth++;}
  exitScope(){this.emit('EXIT');this.scopes.pop();this.depth--;}
  snapshotScopes(){return [...this.outerScopes,...this.scopes].map(m=>new Map(m));}
  compile(){
    this.compileBlock(this.ast.body||[],false);
    this.emit('EMPTY');this.emit('RET');
    return {params:this.params,vararg:!!this.ast.vararg,code:this.finalize()};
  }
  compileBlock(body,newScope=true){
    if(newScope)this.enterScope();
    for(const st of body)this.stmt(st);
    if(newScope)this.exitScope();
  }
  stmt(st){
    switch(st.type){
      case 'Noop': return;
      case 'Local': return this.localStmt(st);
      case 'LocalFunction': return this.localFunction(st);
      case 'Assign': return this.assign(st);
      case 'CallStmt': this.single(st.expr);this.emit('POP');return;
      case 'Return': this.exprListPack(st.values);this.emit('RET');return;
      case 'Do': this.compileBlock(st.body,true);return;
      case 'If': return this.ifStmt(st);
      case 'While': return this.whileStmt(st);
      case 'Repeat': return this.repeatStmt(st);
      case 'ForNum': return this.forNum(st);
      case 'ForIn': return this.forIn(st);
      case 'Break': return this.breakStmt();
      case 'Continue': return this.continueStmt();
      default: throw new Error('unsupported statement '+st.type+' line '+(st.line||'?'));
    }
  }
  localStmt(st){
    // Initializers run before the new locals enter lexical scope.
    this.exprListPack(st.values);
    const ids=st.names.map(()=>this.P.bind());
    for(let i=0;i<ids.length;i++){
      this.emit('PGET',i+1);
      this.emit('DECL',ids[i]);
    }
    this.emit('POP');
    for(let i=0;i<ids.length;i++) this.scopes[this.scopes.length-1].set(st.names[i],ids[i]);
  }
  localFunction(st){
    const id=this.define(st.name);
    this.emit('K',this.P.c(null));this.emit('DECL',id);
    const fid=this.P.addFunction(st.fn,this.snapshotScopes(),false);
    this.emit('CLOS',fid);this.emit('SETL',id);
  }
  prepTarget(t){
    if(t.type==='Name'){
      const id=this.resolve(t.name);
      return id!=null?{kind:'l',id}:{kind:'g',name:this.P.c(t.name)};
    }
    if(t.type==='Index'){
      const oi=this.hidden(),ki=this.hidden();
      this.single(t.object);this.emit('DECL',oi);
      this.single(t.key);this.emit('DECL',ki);
      return{kind:'i',oi,ki};
    }
    throw new Error('invalid target');
  }
  getTarget(d){
    if(d.kind==='l')this.emit('GETL',d.id);
    else if(d.kind==='g')this.emit('GETG',d.name);
    else {this.emit('GETL',d.oi);this.emit('GETL',d.ki);this.emit('GETI');}
  }
  setTarget(d){
    if(d.kind==='l')this.emit('SETL',d.id);
    else if(d.kind==='g')this.emit('SETG',d.name);
    else {this.emit('GETL',d.oi);this.emit('GETL',d.ki);this.emit('SETI');}
  }
  assign(st){
    const ds=st.targets.map(t=>this.prepTarget(t));
    if(st.op!=='='){
      this.getTarget(ds[0]);
      this.single(st.values[0]);
      const bop=st.op.slice(0,-1);
      this.emit('BIN',BINOPS[bop]);
      this.setTarget(ds[0]);
      return;
    }
    this.exprListPack(st.values);
    for(let i=0;i<ds.length;i++){
      this.emit('PGET',i+1);
      this.setTarget(ds[i]);
    }
    this.emit('POP');
  }
  ifStmt(st){
    const end=this.label();
    for(const cl of st.clauses){
      const next=this.label();
      this.single(cl.cond);this.j('JF',next);
      this.compileBlock(cl.body,true);this.j('JMP',end);this.mark(next);
    }
    if(st.elseBody&&st.elseBody.length)this.compileBlock(st.elseBody,true);
    this.mark(end);
  }
  whileStmt(st){
    const start=this.label(), cleanup=this.label(), end=this.label();
    this.mark(start);this.single(st.cond);this.j('JF',end);
    this.enterScope();
    const bodyDepth=this.depth;
    this.loops.push({breakLabel:cleanup,breakDepth:bodyDepth-1,continueLabel:start,continueDepth:bodyDepth-1});
    for(const x of st.body)this.stmt(x);
    this.loops.pop();
    this.exitScope();this.j('JMP',start);
    this.mark(cleanup); // breaks arrive already unwound to outer depth
    this.j('JMP',end);
    this.mark(end);
  }
  repeatStmt(st){
    const start=this.label(), cond=this.label(), cleanup=this.label(), end=this.label();
    this.mark(start);this.enterScope();
    const repDepth=this.depth;
    this.loops.push({breakLabel:cleanup,breakDepth:repDepth-1,continueLabel:cond,continueDepth:repDepth});
    for(const x of st.body)this.stmt(x);
    this.loops.pop();
    this.mark(cond);this.single(st.cond);
    const again=this.label();this.j('JF',again);
    this.emit('EXIT');this.j('JMP',end);
    this.mark(again);this.emit('EXIT');this.j('JMP',start);
    this.scopes.pop();this.depth--;
    this.mark(cleanup);this.j('JMP',end);
    this.mark(end);
  }
  forNum(st){
    this.enterScope(); // loop control scope
    const idx=this.hidden(),lim=this.hidden(),step=this.hidden();
    this.single(st.init);this.emit('DECL',idx);
    this.single(st.limit);this.emit('DECL',lim);
    if(st.step)this.single(st.step);else this.emit('K',this.P.c(1));this.emit('DECL',step);
    const start=this.label(), incr=this.label(), cleanup=this.label(), done=this.label();
    this.mark(start);this.emit('GETL',idx);this.emit('GETL',lim);this.emit('GETL',step);this.emit('FORTEST');this.j('JF',cleanup);
    this.enterScope();
    const varId=this.define(st.name);
    this.emit('GETL',idx);this.emit('DECL',varId);
    const bodyDepth=this.depth;
    this.loops.push({breakLabel:cleanup,breakDepth:bodyDepth-1,continueLabel:incr,continueDepth:bodyDepth-1});
    for(const x of st.body)this.stmt(x);
    this.loops.pop();
    this.exitScope();
    this.mark(incr);this.emit('GETL',idx);this.emit('GETL',step);this.emit('BIN',BINOPS['+']);this.emit('SETL',idx);this.j('JMP',start);
    this.mark(cleanup);this.exitScope();this.mark(done);
  }
  forIn(st){
    this.enterScope();
    const iter=this.hidden(),state=this.hidden(),ctrl=this.hidden(),res=this.hidden();
    this.exprListPack(st.values);
    this.emit('PGET',1);this.emit('DECL',iter);
    this.emit('PGET',2);this.emit('DECL',state);
    this.emit('PGET',3);this.emit('DECL',ctrl);
    this.emit('POP');
    const start=this.label(), body=this.label(), cont=this.label(), cleanup=this.label(), end=this.label();
    this.mark(start);
    this.emit('GETL',iter);this.emit('GETL',state);this.emit('GETL',ctrl);this.emit('PACK',2); // state,ctrl -> args pack; iter remains below
    this.emit('CALLM');this.emit('DECL',res);
    this.emit('GETL',res);this.emit('PGET',1);this.emit('SETL',ctrl);this.emit('POP');
    this.emit('GETL',ctrl);this.j('JNIL',cleanup);
    this.enterScope();
    const ids=st.names.map(n=>this.define(n));
    for(let i=0;i<ids.length;i++){this.emit('GETL',res);this.emit('PGET',i+1);this.emit('DECL',ids[i]);this.emit('POP');}
    const bodyDepth=this.depth;
    this.loops.push({breakLabel:cleanup,breakDepth:bodyDepth-1,continueLabel:cont,continueDepth:bodyDepth-1});
    for(const x of st.body)this.stmt(x);
    this.loops.pop();
    this.exitScope();
    this.mark(cont);this.j('JMP',start);
    this.mark(cleanup);this.exitScope();this.mark(end);
  }
  breakStmt(){
    const l=this.loops[this.loops.length-1];if(!l)throw new Error('break outside loop');
    const n=this.depth-l.breakDepth;if(n>0)this.emit('UNWIND',n);this.j('JMP',l.breakLabel);
  }
  continueStmt(){
    const l=this.loops[this.loops.length-1];if(!l)throw new Error('continue outside loop');
    const n=this.depth-l.continueDepth;if(n>0)this.emit('UNWIND',n);this.j('JMP',l.continueLabel);
  }
  isMulti(e){return e&&((e.type==='Call')||(e.type==='MethodCall')||(e.type==='Vararg'));}
  exprListPack(list){
    if(!list||list.length===0){this.emit('EMPTY');return;}
    for(let i=0;i<list.length-1;i++)this.single(list[i]);
    const last=list[list.length-1];
    if(this.isMulti(last)){
      this.multi(last);
      this.emit('MERGE',list.length-1);
    }else{
      this.single(last);this.emit('PACK',list.length);
    }
  }
  multi(e){
    if(e.type==='Call'){
      this.single(e.callee);this.exprListPack(e.args);this.emit('CALLM');return;
    }
    if(e.type==='MethodCall'){
      this.single(e.object);this.exprListPack(e.args);this.emit('MCALLM',this.P.c(e.method));return;
    }
    if(e.type==='Vararg'){this.emit('VARM');return;}
    this.single(e);this.emit('PACK',1);
  }
  single(e){
    switch(e.type){
      case 'Nil':this.emit('K',this.P.c(null));return;
      case 'Boolean':this.emit('K',this.P.c(e.value));return;
      case 'Number':this.emit('K',this.P.c(parseNumber(e.raw)));return;
      case 'String':this.emit('K',this.P.c(e.value));return;
      case 'Name':{const id=this.resolve(e.name);if(id!=null)this.emit('GETL',id);else this.emit('GETG',this.P.c(e.name));return;}
      case 'Index':this.single(e.object);this.single(e.key);this.emit('GETI');return;
      case 'Group':this.single(e.expr);return;
      case 'Vararg':this.emit('VAR1');return;
      case 'Unary':this.single(e.expr);this.emit('UN',UNOPS[e.op]);return;
      case 'Binary':return this.binary(e);
      case 'Function':{const fid=this.P.addFunction(e,this.snapshotScopes(),false);this.emit('CLOS',fid);return;}
      case 'Call':this.single(e.callee);this.exprListPack(e.args);this.emit('CALL1');return;
      case 'MethodCall':this.single(e.object);this.exprListPack(e.args);this.emit('MCALL1',this.P.c(e.method));return;
      case 'Table':return this.table(e);
      case 'IfExpr':return this.ifExpr(e);
      default:throw new Error('unsupported expression '+e.type+' line '+(e.line||'?'));
    }
  }
  binary(e){
    if(e.op==='and'){
      const end=this.label();this.single(e.left);this.emit('DUP');this.j('JF',end);this.emit('POP');this.single(e.right);this.mark(end);return;
    }
    if(e.op==='or'){
      const end=this.label();this.single(e.left);this.emit('DUP');this.j('JT',end);this.emit('POP');this.single(e.right);this.mark(end);return;
    }
    this.single(e.left);this.single(e.right);this.emit('BIN',BINOPS[e.op]);
  }
  ifExpr(e){
    const no=this.label(),end=this.label();this.single(e.cond);this.j('JF',no);this.single(e.yes);this.j('JMP',end);this.mark(no);this.single(e.no);this.mark(end);
  }
  table(e){
    this.emit('NEWT');let ai=1;
    for(let i=0;i<e.fields.length;i++){
      const f=e.fields[i];
      if(f.kind==='key'){
        this.single(f.key);this.single(f.value);this.emit('TSET');
      }else{
        const last=i===e.fields.length-1;
        if(last&&this.isMulti(f.value)){this.multi(f.value);this.emit('TAPPM',ai);}
        else{this.single(f.value);this.emit('TSETN',ai);}
        ai++;
      }
    }
  }
}

function parseNumber(raw){
  let s=String(raw).replace(/_/g,'');
  if(/^0[bB][01]+$/.test(s)) return parseInt(s.slice(2),2);
  // JS does not parse Lua hex floats; handle a minimal p exponent form.
  if(/^0[xX]/.test(s)&&/[pP]/.test(s)){
    const m=s.match(/^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?[pP]([+-]?\d+)$/);
    if(!m)throw new Error('bad hex float '+raw);
    let v=parseInt(m[1]||'0',16);const frac=m[2]||'';for(let i=0;i<frac.length;i++)v+=parseInt(frac[i],16)/Math.pow(16,i+1);return v*Math.pow(2,parseInt(m[3],10));
  }
  const n=Number(s);if(!Number.isFinite(n)&&!/^[-+]?Infinity$/.test(s))throw new Error('bad number '+raw);return n;
}

function compileSource(source){const p=new ProgramCompiler();return p.compile(source);}





const ARITY={
 K:1,GETL:1,DECL:1,SETL:1,GETG:1,SETG:1,GETI:0,SETI:0,POP:0,DUP:0,
 UN:1,BIN:1,JMP:1,JF:1,JT:1,ENTER:0,EXIT:0,UNWIND:1,CLOS:1,
 EMPTY:0,PACK:1,MERGE:1,PGET:1,CALL1:0,CALLM:0,MCALL1:1,MCALLM:1,VAR1:0,VARM:0,RET:0,
 NEWT:0,TSET:0,TSETN:1,TAPPM:1,FORTEST:0,JNIL:1
};
const SCALE=618895/331706;
const BANNER='-- This file was protected using WakeHub Obfuscator v15.0 [https://wake-obfuscator.xyzcheatz.workers.dev]';
const TE=new TextEncoder();
function bl(s){return TE.encode(s).length;}

function seedRng(seed){let a=seed>>>0;return()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296;};}
function randomSeed(){const a=new Uint32Array(1);crypto.getRandomValues(a);return a[0]>>>0;}
function shuffle(a,r){a=a.slice();for(let i=a.length-1;i>0;i--){const j=Math.floor(r()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;}
class W{constructor(){this.a=[];}u8(v){this.a.push(v&255)} var(v){v=Math.floor(v);do{let b=v%128;v=Math.floor(v/128);if(v)b+=128;this.u8(b)}while(v)} f64(v){const b=new ArrayBuffer(8);new DataView(b).setFloat64(0,v,true);for(const x of new Uint8Array(b))this.u8(x)} bytes(xs){for(const x of xs)this.u8(x)} out(){return Uint8Array.from(this.a)}}
function opMap(r){const vals=shuffle(Array.from({length:220},(_,i)=>i+20),r).slice(0,OPS.length);const m={};OPS.forEach((o,i)=>m[o]=vals[i]);return m;}
function serialize(P,m,tags,tail=0,rng=Math.random){
 const w=new W();w.bytes([87,86,77,54]);
 w.var(P.constants.length);
 for(const c of P.constants){
  if(c===null)w.u8(tags.nil); else if(c===false)w.u8(tags.false); else if(c===true)w.u8(tags.true);
  else if(typeof c==='number'){w.u8(tags.num);w.f64(c)}
  else {w.u8(tags.str);const b=TE.encode(c);w.var(b.length);w.bytes(b)}
 }
 w.var(P.functions.length);
 for(const f of P.functions){
  w.var(f.params.length);for(const id of f.params)w.var(id);w.u8(f.vararg?1:0);
  const mask=1+Math.floor(rng()*255);w.u8(mask);
  w.var(f.code.length);
  for(const ins of f.code){w.u8(m[ins[0]]^mask);for(let i=1;i<ins.length;i++)w.var(ins[i]);}
 }
 w.var(P.main);
 for(let i=0;i<tail;i++)w.u8(Math.floor(rng()*256));
 return w.out();
}
function encrypt(bytes,key,salt){const out=new Uint8Array(bytes.length);let a=key>>>0,b=salt>>>0;for(let i=0;i<bytes.length;i++){a=(a*1664525+1013904223)%4294967296;b=(b*1103515+12345)%4294967296;const k=((Math.floor(a/65536)^Math.floor(b/16777216)^(i&255))&255);out[i]=bytes[i]^k;}return out;}
function adler32(bytes){let a=1,b=0;for(const x of bytes){a=(a+x)%65521;b=(b+a)%65521;}return (b*65536+a)>>>0;}
function addJunkFunctions(P,r){const count=Math.min(32,Math.max(2,Math.floor(P.functions.length*0.08)+1));for(let i=0;i<count;i++){const ci=P.constants.length;P.constants.push(Math.floor(r()*1000000000));P.functions.push({params:[],vararg:false,code:[['K',ci],['POP'],['EMPTY'],['RET']]});}}
const B64CH='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function customB64(bytes,alphabet){let out='';for(let i=0;i<bytes.length;i+=3){const a=bytes[i],b=i+1<bytes.length?bytes[i+1]:0,c=i+2<bytes.length?bytes[i+2]:0;const v=a*65536+b*256+c;out+=alphabet[Math.floor(v/262144)%64]+alphabet[Math.floor(v/4096)%64]+(i+1<bytes.length?alphabet[Math.floor(v/64)%64]:'=')+(i+2<bytes.length?alphabet[v%64]:'=');}return out;}
function splitPayload(s,r){const a=[];let i=0;while(i<s.length){const n=3200+Math.floor(r()*3600);a.push(s.slice(i,i+n));i+=n;}return a;}
function luaStr(s){return '"'+s+'"';}
function randName(r,used){const A='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',B=A+'0123456789';while(1){let s='_';let n=5+Math.floor(r()*6);for(let i=0;i<n;i++)s+=(i?B:A)[Math.floor(r()*(i?B.length:A.length))];if(!used.has(s)){used.add(s);return s;}}}
function minifyLuau(src){const ts=new Lexer(src).tokenize();let o='',prev=null;for(const t of ts){if(t.type==='eof')break;const raw=t.type==='string'?t.raw:t.raw||t.value;const word=t.type==='id'||t.type==='kw'||t.type==='number';const pword=prev&&(prev.type==='id'||prev.type==='kw'||prev.type==='number');if(word&&pword)o+=' ';if(prev&&prev.value==='-'&&t.value==='-')o+=' ';o+=raw;prev=t;}return o;}
function dispatchTree(entries,indent=''){
 if(entries.length<=3){return entries.map((e,i)=>(i?'elseif ':'if ')+'__O=='+e[0]+' then '+e[1]).join(' ')+' else error("invalid vm opcode",0) end';}
 const mid=Math.floor(entries.length/2),left=entries.slice(0,mid),right=entries.slice(mid),pivot=right[0][0];
 return 'if __O<'+pivot+' then '+dispatchTree(left)+' else '+dispatchTree(right)+' end';
}
function runtimeSource(payload,payloadLen,m,tags,key,salt,checksum,r){
 const rawChunks=splitPayload(payload,r);const perm=shuffle(rawChunks.map((_,i)=>i),r);const chunks=perm.map(i=>rawChunks[i]);const order=new Array(rawChunks.length);perm.forEach((orig,stored)=>order[orig]=stored+1);
 const used=new Set();const vars=['__A','__M','__D','__B','__W','__Q','__U','__C','__F','__H','__i','__n','__t','__j','__R','__G','__E','__S','__N','__P','__Z','__V','__X','__I','__O','__K','__L','__Y','__T'];
 const repl={};for(const v of vars)repl[v]=randName(r,used);
 const arityEntries=Object.entries(m).map(([name,val])=>'['+val+']='+ARITY[name]).join(',');
 const handlers={
 K:'__P(__C[__I[2]+1])',GETL:'__P(__Q(__E,__I[2]).v)',DECL:'__E.v[__I[2]]={v=__Z()}',SETL:'__Q(__E,__I[2]).v=__Z()',GETG:'__P(__G[__C[__I[2]+1]])',SETG:'__G[__C[__I[2]+1]]=__Z()',
 GETI:'local k=__Z() local o=__Z() __P(o[k])',SETI:'local k=__Z() local o=__Z() local v=__Z() o[k]=v',POP:'__Z()',DUP:'__P(__S[__N])',
 UN:'local v=__Z() local u=__I[2] if u==1 then __P(not v) elseif u==2 then __P(-v) else __P(#v) end',
 BIN:'local b=__Z() local a=__Z() local q=__I[2] if q==1 then __P(a+b) elseif q==2 then __P(a-b) elseif q==3 then __P(a*b) elseif q==4 then __P(a/b) elseif q==5 then __P(a//b) elseif q==6 then __P(a%b) elseif q==7 then __P(a^b) elseif q==8 then __P(a..b) elseif q==9 then __P(a==b) elseif q==10 then __P(a~=b) elseif q==11 then __P(a<b) elseif q==12 then __P(a>b) elseif q==13 then __P(a<=b) else __P(a>=b) end',
 JMP:'__X=__I[2]+1',JF:'local v=__Z() if not v then __X=__I[2]+1 end',JT:'local v=__Z() if v then __X=__I[2]+1 end',JNIL:'local v=__Z() if v==nil then __X=__I[2]+1 end',
 ENTER:'__E={p=__E,v={}}',EXIT:'__E=__E.p',UNWIND:'for z=1,__I[2] do __E=__E.p end',
 CLOS:'local f=__I[2]+1 local e=__E __P(function(...) return __R(f,e,...) end)',EMPTY:'__P({n=0})',
 PACK:'local n=__I[2] local p={n=n} for z=n,1,-1 do p[z]=__Z() end __P(p)',
 MERGE:'local n=__I[2] local q=__Z() local p={n=n+q.n} for z=n,1,-1 do p[z]=__Z() end for z=1,q.n do p[n+z]=q[z] end __P(p)',
 PGET:'local p=__S[__N] __P(p[__I[2]])',
 CALL1:'local a=__Z() local f=__Z() local q=table.pack(f(table.unpack(a,1,a.n))) __P(q[1])',CALLM:'local a=__Z() local f=__Z() __P(table.pack(f(table.unpack(a,1,a.n))))',
 MCALL1:'local a=__Z() local o=__Z() local f=o[__C[__I[2]+1]] local q=table.pack(f(o,table.unpack(a,1,a.n))) __P(q[1])',MCALLM:'local a=__Z() local o=__Z() local f=o[__C[__I[2]+1]] __P(table.pack(f(o,table.unpack(a,1,a.n))))',
 VAR1:'__P(__V[1])',VARM:'__P(__V)',RET:'local q=__Z() return table.unpack(q,1,q.n)',
 NEWT:'__P({})',TSET:'local v=__Z() local k=__Z() local o=__S[__N] o[k]=v',TSETN:'local v=__Z() local o=__S[__N] o[__I[2]]=v',TAPPM:'local q=__Z() local o=__S[__N] local a=__I[2] for z=1,q.n do o[a+z-1]=q[z] end',
 FORTEST:'local s=__Z() local l=__Z() local x=__Z() __P((s>=0 and x<=l)or(s<0 and x>=l))'
 };
 const entries=Object.entries(m).map(([name,val])=>[val,handlers[name]]).sort((a,b)=>a[0]-b[0]);
 const dispatch=dispatchTree(entries);
 const alphabetHolder='__CUSTOM_ALPHA__';
 const chunkLua='{'+chunks.map(luaStr).join(',')+'}',orderLua='{'+order.join(',')+'}';
 let src=`local __L=${chunkLua} local __Y=${orderLua} local __T={} for __i=1,#__Y do __T[__i]=__L[__Y[__i]] end local __A=table.concat(__T) local __H=${luaStr(alphabetHolder)} local __M={} for __i=1,#__H do __M[string.byte(__H,__i)]=__i-1 end local __B=buffer.create(${payloadLen}) local __W=0 for __i=1,#__A,4 do local a=__M[string.byte(__A,__i)]or 0 local b=__M[string.byte(__A,__i+1)]or 0 local c=__M[string.byte(__A,__i+2)]or 0 local d=__M[string.byte(__A,__i+3)]or 0 local v=a*262144+b*4096+c*64+d buffer.writeu8(__B,__W,math.floor(v/65536)%256)__W+=1 if string.sub(__A,__i+2,__i+2)~="=" then buffer.writeu8(__B,__W,math.floor(v/256)%256)__W+=1 end if string.sub(__A,__i+3,__i+3)~="=" then buffer.writeu8(__B,__W,v%256)__W+=1 end end local __D=${key} local __K=${salt} for __i=0,${payloadLen-1} do __D=(__D*1664525+1013904223)%4294967296 __K=(__K*1103515+12345)%4294967296 local k=bit32.band(bit32.bxor(bit32.bxor(math.floor(__D/65536),math.floor(__K/16777216)),bit32.band(__i,255)),255) buffer.writeu8(__B,__i,bit32.bxor(buffer.readu8(__B,__i),k))end if buffer.readstring(__B,0,4)~="WVM6" then error("vm header mismatch",0)end local ca,cb=1,0 for z=0,${payloadLen-1} do ca=(ca+buffer.readu8(__B,z))%65521 cb=(cb+ca)%65521 end if cb*65536+ca~=${checksum} then error("vm integrity failure",0)end local __Q=4 local function __U() local r=0 local p=1 while true do local b=buffer.readu8(__B,__Q)__Q+=1 r+=bit32.band(b,127)*p if b<128 then return r end p*=128 end end local __C={} local __n=__U() for __i=1,__n do local t=buffer.readu8(__B,__Q)__Q+=1 if t==${tags.nil} then __C[__i]=nil elseif t==${tags.false} then __C[__i]=false elseif t==${tags.true} then __C[__i]=true elseif t==${tags.num} then __C[__i]=buffer.readf64(__B,__Q)__Q+=8 elseif t==${tags.str} then local n=__U() __C[__i]=buffer.readstring(__B,__Q,n)__Q+=n else error("bad vm constant",0)end end local __H={${arityEntries}} local __F={} local __n=__U() for __i=1,__n do local p={} local n=__U() for z=1,n do p[z]=__U()end local v=buffer.readu8(__B,__Q)==1 __Q+=1 local mk=buffer.readu8(__B,__Q)__Q+=1 local c={} local x=__U() for z=1,x do local o=bit32.bxor(buffer.readu8(__B,__Q),mk)__Q+=1 local q={o} local a=__H[o] if a==nil then error("bad vm instruction",0)end for y=1,a do q[y+1]=__U()end c[z]=q end __F[__i]={p=p,v=v,c=c}end local __j=__U() local __G=(getfenv and getfenv(0))or _G local function __Q(e,id) while e do local c=e.v[id] if c~=nil then return c end e=e.p end error("invalid vm cell",0)end local __R local function __t(fid,cap,...) local f=__F[fid] local a=table.pack(...) local __E={p=cap,v={}} for z=1,#f.p do __E.v[f.p[z]]={v=a[z]}end local __V=table.pack(table.unpack(a,#f.p+1,a.n)) local __S={} local __N=0 local function __P(v)__N+=1 __S[__N]=v end local function __Z() local v=__S[__N] __S[__N]=nil __N-=1 return v end local __X=1 while true do local __I=f.c[__X] if not __I then return end __X+=1 local __O=__I[1] ${dispatch} end end __R=__t return __R(__j+1,nil,...)`;
 return {src,alphabetHolder,repl};
}
function applyNames(src,repl){for(const [a,b] of Object.entries(repl))src=src.replace(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'g'),b);return src;}
function makeBuild(source,opts={}){
 const seed=opts.seed==null?randomSeed():opts.seed>>>0,r=seedRng(seed);
 const P=compileSource(source);addJunkFunctions(P,r);const m=opMap(r);
 const tagVals=shuffle([3,17,61,143,229,251,77,118,202],r).slice(0,5);const tags={nil:tagVals[0],false:tagVals[1],true:tagVals[2],num:tagVals[3],str:tagVals[4]};
 const alpha=shuffle(B64CH.split(''),r).join('');const key=(Math.floor(r()*0xffffffff)>>>0)||123456789;const salt=(Math.floor(r()*0xffffffff)>>>0)||362436069;
 const target=opts.scale===false?0:Math.round(bl(source)*SCALE);
 let tail=0,binary,enc,payload,rt,out,checksum;
 for(let pass=0;pass<6;pass++){
   binary=serialize(P,m,tags,tail,r);checksum=adler32(binary);enc=encrypt(binary,key,salt);payload=customB64(enc,alpha);rt=runtimeSource(payload,binary.length,m,tags,key,salt,checksum,r);out=applyNames(rt.src.replace(rt.alphabetHolder,alpha),rt.repl);out=BANNER+'\n'+minifyLuau(out);
   if(!target||bl(out)>=target)break;
   const need=target-bl(out);tail+=Math.max(1,Math.floor(need*0.70));
 }
 if(target&&bl(out)<target){const n=target-bl(out);out+='\n--'+randomPad(Math.max(0,n-3),r);if(bl(out)<target)out+=' '.repeat(target-bl(out));}
 return {output:out,program:P,seed,target,actual:bl(out),opcodeMap:m,binaryBytes:binary.length,checksum};
}
function randomPad(n,r){const A='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_~!@#$%^&*()[]{}<>?/|;:,.+-=';let a=new Array(n);for(let i=0;i<n;i++)a[i]=A[Math.floor(r()*A.length)];return a.join('');}



const $=q=>document.querySelector(q);
const input=$("#input"),output=$("#output");
const enc=new TextEncoder();
function size(s){return enc.encode(s).length}
function fmt(n){return Number(n||0).toLocaleString()}
function update(){
  $("#inSize").textContent=fmt(size(input.value))+" bytes";
  $("#outSize").textContent=fmt(size(output.value))+" bytes";
}
input.addEventListener("input",update);

$("#go").addEventListener("click",()=>{
  if(!input.value.trim()){output.value="";update();return}
  $("#state").innerHTML='<span class="dot"></span>Compiling VM...';
  $("#go").disabled=true;
  requestAnimationFrame(()=>setTimeout(()=>{
    try{
      const started=performance.now();
      const b=makeBuild(input.value,{scale:true});
      output.value=b.output;
      const ins=b.program.functions.reduce((n,f)=>n+f.code.length,0);
      $("#seed").textContent=(b.seed>>>0).toString(16).padStart(8,"0");
      $("#funcs").textContent=fmt(b.program.functions.length);
      $("#instructions").textContent=fmt(ins);
      $("#constants").textContent=fmt(b.program.constants.length);
      $("#binary").textContent=fmt(b.binaryBytes)+" bytes";
      $("#checksum").textContent=(b.checksum>>>0).toString(16).padStart(8,"0");
      $("#ratio").textContent=(b.actual/Math.max(1,size(input.value))).toFixed(3)+"×";
      $("#time").textContent=Math.round(performance.now()-started)+" ms";
      $("#state").innerHTML='<span class="dot"></span>Done';
      update();
    }catch(e){
      console.error(e);
      output.value="-- Obfuscation failed\n-- "+String(e&&e.message||e);
      $("#state").innerHTML='<span class="dot bad"></span>Compile error';
      update();
    }finally{$("#go").disabled=false}
  },0));
});

$("#copy").addEventListener("click",async()=>{
  if(!output.value)return;
  await navigator.clipboard.writeText(output.value);
  const b=$("#copy"),x=b.textContent;
  b.textContent="Copied!";
  setTimeout(()=>b.textContent=x,900);
});
$("#download").addEventListener("click",()=>{
  if(!output.value)return;
  const blob=new Blob([output.value],{type:"text/plain;charset=utf-8"});
  const a=document.createElement("a");
  a.href=URL.createObjectURL(blob);
  a.download="wakehub-v15-obfuscated.lua";
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
});
$("#clear").addEventListener("click",()=>{
  input.value="";output.value="";
  for(const id of ["seed","funcs","instructions","constants","binary","checksum","time"])$("#"+id).textContent="—";
  $("#ratio").textContent="—";
  $("#state").innerHTML='<span class="dot"></span>Ready';
  update();
});
update();
