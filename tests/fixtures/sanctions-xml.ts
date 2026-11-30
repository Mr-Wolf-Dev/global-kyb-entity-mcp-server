/** Trimmed excerpts of the real OFAC, EU FSF and UK FCDO XML exports (structure kept as published). */

export const OFAC_XML = `<?xml version="1.0" standalone="yes"?>
<sdnList xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">
  <publshInformation><Publish_Date>11/23/2026</Publish_Date><Record_Count>4</Record_Count></publshInformation>
  <sdnEntry>
    <uid>36</uid><lastName>AEROCARIBBEAN AIRLINES</lastName><sdnType>Entity</sdnType>
    <programList><program>CUBA</program></programList>
    <idList>
      <id><uid>1</uid><idType>Registration Number</idType><idNumber>1027700043502</idNumber><idCountry>Russia</idCountry></id>
      <id><uid>2</uid><idType>Organization Established Date</idType><idNumber>1990</idNumber></id>
      <id><uid>3</uid><idType>Secondary sanctions risk:</idType><idNumber>Ukraine-/Russia-Related</idNumber></id>
    </idList>
    <akaList><aka><uid>12</uid><type>a.k.a.</type><category>strong</category><lastName>AERO-CARIBBEAN</lastName></aka></akaList>
  </sdnEntry>
  <sdnEntry>
    <uid>9001</uid><firstName>John</firstName><lastName>DOE</lastName><sdnType>Individual</sdnType>
    <programList><program>SDGT</program></programList>
  </sdnEntry>
  <sdnEntry>
    <uid>9002</uid><lastName>PETREL 8</lastName><sdnType>Vessel</sdnType>
    <programList><program>DPRK3</program><program>DPRK4</program></programList>
    <idList><id><uid>4</uid><idType>Vessel Registration Identification</idType><idNumber>IMO 9562233</idNumber></id></idList>
  </sdnEntry>
  <sdnEntry>
    <uid>9003</uid><lastName>BANK &amp; TRUST</lastName><sdnType>Entity</sdnType>
    <programList><program>IRAN</program></programList>
    <akaList><aka><uid>13</uid><type>a.k.a.</type><category>weak</category><firstName>B</firstName><lastName>TRUST</lastName></aka></akaList>
  </sdnEntry>
</sdnList>`;

export const EU_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export" generationDate="2026-11-27T12:03:46.168+01:00" globalFileId="215468">
  <sanctionEntity designationDetails="" unitedNationId="" euReferenceNumber="EU.27.28" logicalId="13">
    <regulation programme="IRQ" publicationDate="2003-07-08" logicalId="348"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias wholeName="Saddam Hussein Al-Tikriti" strong="true" logicalId="17"/>
  </sanctionEntity>
  <sanctionEntity designationDate="2016-03-02" designationDetails="" unitedNationId="" euReferenceNumber="EU.4198.83" logicalId="107840">
    <regulation programme="PRK" publicationDate="2022-09-12" logicalId="161780"/>
    <regulation programme="PRK" publicationDate="2016-03-05" logicalId="161781"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Chongchongang Shipping Company" strong="true" logicalId="107841"/>
    <nameAlias wholeName="Chong Chon Gang Shipping Co. Ltd." strong="true" logicalId="107899"/>
    <identification number="5342883" identificationTypeCode="imo" identificationTypeDescription="IMO (vessel identification)" logicalId="107898"/>
  </sanctionEntity>
  <sanctionEntity designationDetails="" unitedNationId="" euReferenceNumber="" logicalId="555">
    <regulation programme="RUS" publicationDate="2022-02-23" logicalId="1"/>
    <regulation programme="UKR" publicationDate="2014-03-17" logicalId="2"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Société Générale d'Exemple" strong="true" logicalId="556"/>
  </sanctionEntity>
</export>`;

export const UK_XML = `<?xml version="1.0" encoding="utf-8"?>
<Designations xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <DateGenerated>26/11/2026</DateGenerated>
  <Designation>
    <LastUpdated>04/08/2026</LastUpdated><DateDesignated>29/06/2012</DateDesignated>
    <UniqueID>AFG0001</UniqueID>
    <Names>
      <Name><Name6>HAJI KHAIRULLAH HAJI SATTAR MONEY EXCHANGE</Name6><NameType>Primary Name</NameType></Name>
      <Name><Name6>Haji Alim Hawala</Name6><NameType>Alias</NameType></Name>
    </Names>
    <RegimeName>The Afghanistan (Sanctions) (EU Exit) Regulations 2020</RegimeName>
    <IndividualEntityShip>Entity</IndividualEntityShip>
    <EntityDetails><BusinessRegistrationNumbers><BusinessRegistrationNumber>OGRN 1234567890</BusinessRegistrationNumber></BusinessRegistrationNumbers></EntityDetails>
  </Designation>
  <Designation>
    <DateDesignated>01/01/2020</DateDesignated><UniqueID>RUS9999</UniqueID>
    <Names><Name><Name1>Ivan</Name1><Name6>Ivanov</Name6><NameType>Primary Name</NameType></Name></Names>
    <RegimeName>The Russia (Sanctions) (EU Exit) Regulations 2019</RegimeName>
    <IndividualEntityShip>Individual</IndividualEntityShip>
  </Designation>
  <Designation>
    <DateDesignated>03/10/2017</DateDesignated><UniqueID>DPR0075</UniqueID>
    <Names>
      <Name><Name6>Petrel 8</Name6><NameType>Primary name</NameType></Name>
      <Name><Name6>Jal Vahini</Name6><NameType>Alias</NameType></Name>
    </Names>
    <RegimeName>The Democratic People's Republic of Korea (Sanctions) (EU Exit) Regulations 2019</RegimeName>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <ShipDetails><Ship><IMONumbers><IMONumber>IMO9562233</IMONumber></IMONumbers></Ship></ShipDetails>
  </Designation>
</Designations>`;
