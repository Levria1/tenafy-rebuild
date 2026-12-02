const { PDFDocument, StandardFonts } = require('pdf-lib');
const payload = () => ({ request_id:'500',lease_id:'400',lease_no:'FIXTURE',signed_on:'2026-11-18',duplicates:0,
  applicant_name:'Fixture & Company',applicant_capacity:'landlord',signed_pdf_url:'/synthetic/contract.pdf',
  term:{start:'2026-12-01',end:'2027-11-30'},rent:{field:'total',amount:228000},
  address:{flat:'A',floor:'5',street:'15 Example Street',district:'Wan Chai',area_code:'H'},
  landlord:{english_name:'Fixture & Company',br_no:'12345678'},
  tenants:[{english_name:'Fixture Person',id_no:'X1234567',id_type:'passport',correspondence_address:'88 Sample Street'}] });

async function certificatePdf(reference='IRN1001', number='CERT1001') {
  const pdf=await PDFDocument.create(),page=pdf.addPage();const font=await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(`Stamp Certificate\nInstrument Reference No: ${reference}\nStamp Certificate No: ${number}\nDuty Paid HK$570.00`,{x:30,y:700,size:12,font});
  return Buffer.from(await pdf.save());
}

module.exports = { payload, certificatePdf };

module.exports.context = id => ({
 request:{id:String(id),signed_file_id:String(id==='503' ? 900 : Number(id)+400),completed_at:'2026-11-18',term_start:'2026-12-01',term_end:'2027-11-30',term_stamp_end:null},
 lease:{id:'400',lease_no:'FIXTURE',start_date:'2026-12-01',end_date:'2027-11-30',amount:19000,price:19000,invoicing:'monthly',credits:0},
 unit:{id:'300',name:'5A',account_name:'Fixture & Company'},
 property:{id:'200',landlord_name:'Fixture & Company',street_address:'15 Example Street',district:'Wan Chai'},
 tenants:[{first_name:'Fixture',last_name:'Person',id_card:'X1234567',id_type:'passport'}],revisions:[],signedTemplateHtml:null,propertyTemplateHtmls:[],
});
