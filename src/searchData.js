// Bilingual content for search and incident features. All business names are fictional.

export const consigneeAr = {
  'Marina Home Living': 'مارينا للمفروشات المنزلية',
  'Oasis Pharmacy': 'صيدلية الواحة',
  'Gulf Electronics': 'إلكترونيات الخليج',
  'Desert Bloom Florist': 'زهور الصحراء',
  'Al Noor Supermarket': 'سوبرماركت النور',
  'Skyline Office Supplies': 'سكاي لاين للأدوات المكتبية',
  'Palm Café Group': 'مجموعة مقهى النخلة',
  'Crescent Hardware': 'الهلال للعدد والأدوات',
  'Falcon Sports': 'الصقر للمعدات الرياضية',
  'Pearl Bakery': 'مخبز اللؤلؤة',
  'Atlas Furniture': 'أطلس للأثاث',
  'Harbor Medical': 'الميناء للمستلزمات الطبية',
  'Nomad Outdoor': 'الرحالة للمعدات الخارجية',
  'Saffron Kitchens': 'مطابخ الزعفران',
  'Dune Fitness': 'الكثبان للياقة البدنية'
};

export const placeAr = {
  'Dubai Marina': 'دبي مارينا',
  'Downtown Dubai': 'وسط مدينة دبي',
  'Business Bay': 'الخليج التجاري',
  'DIFC': 'مركز دبي المالي العالمي',
  'Deira City Centre': 'ديرة سيتي سنتر',
  'Dubai Silicon Oasis': 'واحة دبي للسيليكون',
  'Arabian Ranches': 'المرابع العربية',
  'Mirdif': 'مردف',
  'Jumeirah Lakes Towers': 'أبراج بحيرات جميرا',
  'Palm Jumeirah': 'نخلة جميرا',
  'Al Barsha': 'البرشاء',
  'Jumeirah 1': 'جميرا 1',
  'Motor City': 'موتور سيتي',
  'Dubai Hills': 'دبي هيلز',
  'Al Nahda, Sharjah': 'النهدة، الشارقة',
  'International City': 'المدينة العالمية'
};

// What each consignee typically ships (used for the shipment description)
export const goodsFor = {
  'Marina Home Living': ['Sofa set and cushions', 'Dining table, flat-packed'],
  'Oasis Pharmacy': ['Insulin pens, keep chilled', 'Vaccines, cold chain 2 to 8 C', 'Over-the-counter medicines'],
  'Gulf Electronics': ['Laptops and monitors', 'Smart TVs, fragile'],
  'Desert Bloom Florist': ['Fresh flowers, keep chilled', 'Plant pots and soil'],
  'Al Noor Supermarket': ['Frozen food, keep frozen', 'Dairy products, chilled', 'Rice and dry goods'],
  'Skyline Office Supplies': ['Office chairs', 'Printer paper and toner'],
  'Palm Café Group': ['Coffee beans and syrups', 'Pastries, chilled'],
  'Crescent Hardware': ['Power tools', 'Paint and building supplies'],
  'Falcon Sports': ['Gym equipment', 'Bicycles'],
  'Pearl Bakery': ['Flour and baking supplies', 'Frozen dough, keep frozen'],
  'Atlas Furniture': ['Wardrobe, flat-packed', 'Office desks'],
  'Harbor Medical': ['Medical consumables', 'Lab reagents, keep chilled'],
  'Nomad Outdoor': ['Camping tents and gear', 'Coolers and outdoor furniture'],
  'Saffron Kitchens': ['Fresh produce, chilled', 'Spices and dry goods'],
  'Dune Fitness': ['Treadmill, heavy', 'Yoga mats and weights']
};

// Synonyms: each row is a set of equivalent terms (English and Arabic)
export const synonymSets = [
  ['reefer', 'refrigerated', 'chilled', 'cold', 'frozen', 'مبرد', 'تبريد', 'مجمد'],
  ['pharmacy', 'chemist', 'medicines', 'صيدلية', 'أدوية'],
  ['furniture', 'sofa', 'wardrobe', 'أثاث'],
  ['jlt', 'jumeirah lakes towers'],
  ['dip', 'dubai investments park'],
  ['difc', 'financial centre'],
  ['fragile', 'breakable', 'قابل للكسر'],
  ['bakery', 'pastries', 'مخبز']
];

// Incident notes from drivers and dispatchers, mixed Arabic and English
export const incidentTemplates = [
  {
    category: 'access_denied',
    notes: [
      'Gate closed at {dest}, security would not let the driver in without a pass',
      'Building security refused entry, no delivery permit on file',
      'Compound guard asked for resident approval, driver waited 40 minutes',
      'البوابة مغلقة والأمن رفض دخول السائق بدون تصريح',
      'حارس المجمع طلب موافقة الساكن وانتظر السائق أكثر من نصف ساعة'
    ],
    resolution: 'Called the consignee to register the vehicle plate with security, redelivered the same day.'
  },
  {
    category: 'customer_unreachable',
    notes: [
      'Customer not answering the phone, left a voicemail',
      'Nobody at the address and the phone is switched off',
      'Receiver unavailable until the evening, asked us to come back after 6 pm',
      'العميل لا يرد على الهاتف',
      'لا يوجد أحد في العنوان والهاتف مغلق'
    ],
    resolution: 'Rescheduled over WhatsApp for the next morning slot.'
  },
  {
    category: 'address_unclear',
    notes: [
      'Address says behind Lulu near the metro, could not find the villa',
      'Wrong building number, the tower at {dest} has two entrances',
      'Map pin points to an empty plot, no building there',
      'العنوان غير واضح، خلف لولو بالقرب من المترو',
      'رقم المبنى خطأ ولم أجد المدخل'
    ],
    resolution: 'Got a live location pin from the customer and saved it to the address book.'
  },
  {
    category: 'temperature_excursion',
    notes: [
      'Reefer temperature went above 8 degrees for 20 minutes',
      'Cold chain alarm, unit reading 11 degrees on arrival at {dest}',
      'Chiller unit stopped during loading at the cold store',
      'ارتفعت حرارة الثلاجة فوق ٨ درجات لمدة عشرين دقيقة',
      'إنذار سلسلة التبريد، الحرارة ١١ درجة عند الوصول'
    ],
    resolution: 'Quarantined the pallet, informed QA and swapped to the backup reefer.'
  },
  {
    category: 'damaged_goods',
    notes: [
      'Pallet damaged during unloading, two cartons crushed',
      'Forklift punctured the shrink wrap, goods exposed',
      'Box arrived wet and torn at {dest}',
      'تلفت الطبلية أثناء التفريغ وتضررت كرتونتان',
      'وصلت الكرتونة مبللة وممزقة'
    ],
    resolution: 'Photographed the damage, customer signed with remarks, claim opened with the insurer.'
  },
  {
    category: 'vehicle_breakdown',
    notes: [
      'Flat tyre on the way to {dest}, waiting for roadside assistance',
      'Truck battery dead at the depot, cannot start',
      'Engine warning light came on, driver stopped on the hard shoulder',
      'إطار مثقوب في الطريق والسائق ينتظر المساعدة',
      'بطارية الشاحنة فارغة في المستودع'
    ],
    resolution: 'Roadside assistance dispatched, load transferred to the nearest available van.'
  },
  {
    category: 'delivery_refused',
    notes: [
      'Customer refused delivery, says the order was cancelled',
      'Consignee refused to pay cash on delivery',
      'Receiver rejected the shipment because the quantity is wrong',
      'العميل رفض الاستلام وقال إن الطلب ملغي',
      'رفض المستلم الدفع عند الاستلام'
    ],
    resolution: 'Returned to the hub, sales confirmed the cancellation with the customer.'
  },
  {
    category: 'loading_delay',
    notes: [
      'Loading bay full, waited 90 minutes for a slot',
      'Warehouse paperwork not ready, truck held at the gate',
      'Pickup delayed, goods were not packed when the driver arrived',
      'رصيف التحميل مزدحم وانتظرنا ساعة ونصف',
      'الأوراق غير جاهزة والشاحنة محتجزة عند البوابة'
    ],
    resolution: 'Booked a fixed dock slot with the warehouse for future pickups.'
  },
  {
    category: 'wrong_item',
    notes: [
      'Wrong item delivered, the label belongs to another order',
      'Two shipments swapped between drops',
      'One carton missing from the consignment',
      'تم تسليم منتج خطأ والملصق لطلب آخر',
      'كرتونة ناقصة من الشحنة'
    ],
    resolution: 'Reverse pickup scheduled and the correct item sent on the next route.'
  },
  {
    category: 'missing_documents',
    notes: [
      'Customs documents missing for the free zone exit',
      'Delivery note not signed, customer stamp unavailable',
      'Driver has no copy of the invoice, receiver will not accept',
      'مستندات الجمارك ناقصة للخروج من المنطقة الحرة',
      'إذن التسليم غير موقع ولا يوجد ختم'
    ],
    resolution: 'Ops emailed the documents to the driver, cleared within the hour.'
  }
];

export const incidentCategoryLabel = {
  access_denied: 'Access denied',
  customer_unreachable: 'Customer unreachable',
  address_unclear: 'Address unclear',
  temperature_excursion: 'Temperature excursion',
  damaged_goods: 'Damaged goods',
  vehicle_breakdown: 'Vehicle breakdown',
  delivery_refused: 'Delivery refused',
  loading_delay: 'Loading delay',
  wrong_item: 'Wrong item',
  missing_documents: 'Missing documents'
};
